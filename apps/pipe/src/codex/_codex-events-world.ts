import { controlLine, createLineStream, type LineStream } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpSessionMapping, ClaudeLaunchArgs, JsonRecord, SdkBridgeOptions } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { currentTranscriptOf } from "../acp/acp-transcript-rewind.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * A Codex session driven as Desktop drives it, over fakes at its edges only: Desktop's stdin, the Codex app-servers it
 * starts (one per start, in order), the clock and the stores. What Desktop was shown is `emitted`.
 */

interface CodexEventsWorld {
  readonly emitted: JsonRecord[];
  /** What the session wrote to its log. */
  readonly logs: string[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  /** The Codex app-servers started so far, in order. */
  readonly started: FakeRpc[];
  /** Codex calling one of Desktop's own servers over the bridge the session opened for it. */
  forward: SdkBridgeOptions["forward"];
  /** Releases a rollout read the session is waiting on, with the tail it reads. */
  releaseRolloutRead(tail: string): void;
}

const OWN_ARGS = ["--model=claude-oai--6.2-sol", "--session-id=desktop-codex-events"];

/** What the session finds and leaves outside itself. Without a transcript or a session map, it keeps none. */
interface KeptByWorld {
  /** The lines of its transcript, read and added to. */
  readonly transcript?: string[];
  /** Which thread of Codex's each session is, by the session's id. */
  readonly mappings?: Map<string, AcpSessionMapping>;
  readonly launch?: ClaudeLaunchArgs;
}

function codexDeps(
  emitted: JsonRecord[],
  options: {
    readonly servers: readonly FakeRpc[];
    readonly started: FakeRpc[];
    readonly rollout: Promise<string>;
    readonly logs: string[];
    readonly kept: KeptByWorld;
    onBridge(bridge: SdkBridgeOptions): void;
  },
): CodexSessionDeps {
  let seq = 0;
  const { mappings } = options.kept;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    saveAttached: (): string => "/attached/file",
    moveSession: (): void => undefined,
    launch: options.kept.launch ?? parseClaudeArgs(OWN_ARGS),
    ...(mappings !== undefined && {
      sessionMap: {
        read: (sessionId: string) => Promise.resolve(mappings.get(sessionId)),
        write: (sessionId: string, mapping: AcpSessionMapping): Promise<void> => {
          mappings.set(sessionId, mapping);
          return Promise.resolve();
        },
      },
    }),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (line: string): void => {
      options.logs.push(line);
    },
    startCodex: (): ReturnType<CodexSessionDeps["startCodex"]> => {
      const next = options.servers[options.started.length];
      if (next !== undefined) {
        options.started.push(next);
      }
      return Promise.resolve({ connection: next?.connection, reason: "no more Codex servers in this test" });
    },
    startSdkBridge: (bridge: SdkBridgeOptions): ReturnType<CodexSessionDeps["startSdkBridge"]> => {
      options.onBridge(bridge);
      return Promise.resolve({
        urlPrefix: "http://127.0.0.1:1/mcp",
        token: "t",
        close: (): void => undefined,
      });
    },
    openTranscript: () => ({
      readExisting: (): Promise<string | undefined> => {
        const { transcript } = options.kept;
        return Promise.resolve(transcript && currentTranscriptOf(transcript.join("\n")));
      },
      appendLine: (line: string): Promise<void> => {
        options.kept.transcript?.push(line);
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
    readRolloutTail: () => options.rollout,
  };
}

/** A Codex session given `initialize`, with `servers` to start in order and `desktopServers` of Desktop's. */
function launchCodexWorld(
  servers: readonly FakeRpc[],
  desktopServers: readonly string[] = [],
  kept: KeptByWorld = {},
): CodexEventsWorld {
  const emitted: JsonRecord[] = [];
  const started: FakeRpc[] = [];
  const logs: string[] = [];
  const bridged = Promise.withResolvers<SdkBridgeOptions>();
  const rollout = Promise.withResolvers<string>();
  const stdin = createLineStream();
  const running = runCodexSession(
    codexDeps(emitted, {
      servers,
      started,
      rollout: rollout.promise,
      logs,
      kept,
      onBridge: bridged.resolve,
    }),
    stdin.iterable,
  );
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: desktopServers }));
  return {
    emitted,
    logs,
    stdin,
    running,
    started,
    forward: async (...call) => await (await bridged.promise).forward(...call),
    releaseRolloutRead: rollout.resolve,
  };
}

/** The same, once it has answered `initialize`. */
async function openCodexWorld(
  servers: readonly FakeRpc[],
  desktopServers: readonly string[] = [],
  kept: KeptByWorld = {},
): Promise<CodexEventsWorld> {
  const world = launchCodexWorld(servers, desktopServers, kept);
  await waitUntil(
    () => world.emitted.some((line) => line.type === "control_response"),
    "initialize answered",
  );
  return world;
}

function userLine(uuid: string, content: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

function resultsOf(world: CodexEventsWorld): readonly JsonRecord[] {
  return world.emitted.filter((line) => line.type === "result");
}

function notifyFrom(server: FakeRpc, method: string, params: JsonRecord): void {
  server.emit({ jsonrpc: "2.0", method, params });
}

export type { CodexEventsWorld };
export { launchCodexWorld, notifyFrom, openCodexWorld, resultsOf, userLine };
