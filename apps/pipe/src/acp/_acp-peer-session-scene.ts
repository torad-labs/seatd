import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { inboxKeyPath, peerFolder, validPeerAuth } from "./_acp-peer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type {
  AcpSessionDeps,
  AgentAnswer,
  DiscoveredSkills,
  SessionRecordStore,
  WakeupWatchPort,
} from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { describeError } from "./acp-error.policy.ts";
import type { SettingsHooks } from "./acp-hook-edge.types.ts";
import type { PeerEnv, PeerInbox, PeerInboxOptions } from "./acp-peer.types.ts";
import { openAcpPeerInbox } from "./acp-peer-inbox.service.ts";
import { createSessionRecordStore } from "./acp-session-record.adapter.ts";
import { discoverClaudeSkills } from "./acp-skills.adapter.ts";
import { createTranscriptStore } from "./acp-transcript-store.adapter.ts";

interface SceneOptions {
  readonly open?: Promise<AgentAnswer>;
  readonly firstPrompt?: Promise<AgentAnswer>;
  readonly hasLocalSkills?: boolean;
  discovery?(): Promise<DiscoveredSkills>;
  readonly isUnusable?: boolean;
  readonly failedInput?: Promise<void>;
  readonly blockedRemoval?: Promise<void>;
  readonly isTranscriptBroken?: boolean;
  readonly shutdown?: Promise<void>;
  readonly hooks?: SettingsHooks;
  /** `agy`'s transcript, when a test shows what `agy` read. */
  readonly wakeupWatch?: WakeupWatchPort;
  beforeBusyWrite?(): Promise<void>;
}

interface SessionScene {
  readonly agy: FakeAgy;
  readonly auth: string;
  readonly harness: SessionHarness;
  readonly keyPath: string;
  readonly recordPath: string;
  readonly retiring: Promise<void>;
  readonly root: string;
  readonly running: Promise<void>;
  readonly socketPath: string;
  readonly stdin: LineStream;
}

const TURN_END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };

function brokenTranscript(root: string): ReturnType<typeof createTranscriptStore> {
  // A directory cannot be appended as a transcript.
  return createTranscriptStore(() => root, {
    roots: { agyState: createTranslatorAgyState(undefined), backupRoot: undefined },
    sessionsDir: undefined,
    log: (): void => undefined,
  });
}

function sceneAgent(options: SceneOptions): FakeAgy {
  let isFirstPrompt = true;
  return createFakeAgy((method) => {
    if (method === "open") {
      return options.open ?? { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt" && isFirstPrompt) {
      isFirstPrompt = false;
      return options.firstPrompt ?? TURN_END;
    }
    return TURN_END;
  });
}

function sceneStore(
  record: SessionRecordStore,
  options: {
    readonly published: PromiseWithResolvers<void>;
    readonly retiring: PromiseWithResolvers<void>;
    readonly blockedRemoval: Promise<void> | undefined;
    beforeBusyWrite?: (() => Promise<void>) | undefined;
  },
): SessionRecordStore {
  return {
    ...record,
    write: async (input: Parameters<SessionRecordStore["write"]>[0]): Promise<void> => {
      if (input.isBusy) {
        await options.beforeBusyWrite?.();
      }
      await record.write(input);
      options.published.resolve();
    },
    remove: async (): Promise<void> => {
      options.retiring.resolve();
      await options.blockedRemoval;
      await record.remove();
    },
  };
}

function sceneDeps(
  harness: SessionHarness,
  options: SceneOptions & {
    readonly root: string;
    readonly pid: number;
    readonly record: SessionRecordStore;
    readonly env: PeerEnv;
  },
): AcpSessionDeps {
  const { root, record, env } = options;
  return {
    ...harness.deps,
    ...(options.isUnusable === true && {
      startAgy: () => ({ connection: undefined, reason: "agent did not start" }),
    }),
    ...(options.isTranscriptBroken === true && { openTranscript: () => brokenTranscript(root) }),
    ...(options.hasLocalSkills === true && {
      discoverSkills: () =>
        discoverClaudeSkills({ cwd: root, configDir: root, homeDir: undefined, pluginDir: undefined }),
    }),
    ...(options.discovery !== undefined && { discoverSkills: options.discovery }),
    ...(options.hooks !== undefined && { hooks: options.hooks }),
    peerEnv: env,
    openPeerInbox: (sessionEnv: PeerEnv, inboxOptions: PeerInboxOptions): Promise<PeerInbox | undefined> =>
      openAcpPeerInbox(sessionEnv, {
        ...inboxOptions,
        pid: options.pid,
        sessionsDir: `${root}/sessions`,
      }),
    openSessionRecord: (): SessionRecordStore => record,
  };
}

async function* failingInput(failure: Promise<void>): AsyncGenerator<string> {
  await failure;
  yield "";
}

async function startPeerSession(
  pid: number,
  options: SceneOptions & { trackRoot(root: string): void },
): Promise<SessionScene> {
  const root = await peerFolder();
  options.trackRoot(root);
  const agy = sceneAgent(options);
  const harness = createSessionHarness({
    argv: ["--session-id=peer-test", "--version=2.1.331"],
    agy,
    ...(options.wakeupWatch !== undefined && { wakeupWatch: options.wakeupWatch }),
  });
  const stdin = createLineStream();
  const recordPath = `${root}/sessions/${pid}.json`;
  const published = Promise.withResolvers<void>();
  const retiring = Promise.withResolvers<void>();
  const env: PeerEnv = Object.fromEntries([["XDG_RUNTIME_DIR", root]]);
  const record = createSessionRecordStore({
    path: recordPath,
    cwd: root,
    version: "2.1.331",
    hostSessionId: undefined,
    canNamePeerSocket: true,
    sessionName: "peer-test-lead",
  });
  const store = sceneStore(record, {
    published,
    retiring,
    blockedRemoval: options.blockedRemoval,
    beforeBusyWrite: options.beforeBusyWrite,
  });
  let input = stdin.iterable;
  if (options.failedInput !== undefined) {
    input = failingInput(options.failedInput);
  }
  const running = runAgyDesktop(sceneDeps(harness, { ...options, root, pid, record: store, env }), input, {
    ...(options.shutdown !== undefined && { shutdown: options.shutdown }),
  });
  void running.catch((error: unknown) => {
    if (options.failedInput === undefined) {
      harness.deps.log(`seatd-pipe test scene: unexpected session failure: ${describeError(error)}`);
    }
  });
  const socketPath = `${root}/cc-socks/${pid}.sock`;
  const keyPath = inboxKeyPath(root, pid, socketPath);
  await published.promise;
  const auth = await validPeerAuth(keyPath);
  return {
    agy,
    auth,
    harness,
    keyPath,
    recordPath,
    retiring: retiring.promise,
    root,
    running,
    socketPath,
    stdin,
  };
}

/** Desktop sends a message for later, which waits for the running turn and holds every message sent after it. */
async function holdNextMessages(scene: SessionScene): Promise<void> {
  const content = "the task for later";
  scene.stdin.push({ type: "user", uuid: "held", priority: "later", message: { role: "user", content } });
  scene.stdin.push(controlLine("read-1", { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(scene.harness.emitted, "read-1") !== undefined, "the message read");
}

export type { SceneOptions };
export { holdNextMessages, startPeerSession, TURN_END };
