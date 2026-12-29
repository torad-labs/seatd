import { controlLine, createLineStream, type LineStream } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type {
  AcpSessionMapping,
  ClaudeLaunchArgs,
  JsonRecord,
  SdkBridgeOptions,
  TranscriptStore,
} from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { currentTranscriptOf } from "../acp/acp-transcript-rewind.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { BRIDGE, codexDeps, sessionMapIn } from "./_codex-session-deps.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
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
  /** Called with each line the session adds to that transcript. */
  onRecord?(line: string): void;
  /** Which thread of Codex's each session is, by the session's id. */
  readonly mappings?: Map<string, AcpSessionMapping>;
  readonly launch?: ClaudeLaunchArgs;
}

/** Starts each of `servers` in turn, noting in `started` those it has. */
function startingInTurn(
  servers: readonly FakeRpc[],
  started: FakeRpc[],
): () => ReturnType<CodexSessionDeps["startCodex"]> {
  return () => {
    const next = servers[started.length];
    if (next !== undefined) {
      started.push(next);
    }
    return Promise.resolve({ connection: next?.connection, reason: "no more Codex servers in this test" });
  };
}

function transcriptIn(lines: string[], onRecord: KeptByWorld["onRecord"]): TranscriptStore {
  return {
    readExisting: () => Promise.resolve(currentTranscriptOf(lines.join("\n"))),
    appendLine: (line: string): Promise<void> => {
      lines.push(line);
      onRecord?.(line);
      return Promise.resolve();
    },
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
  const { transcript, mappings } = kept;
  const deps = codexDeps(emitted, {
    launch: kept.launch ?? parseClaudeArgs(OWN_ARGS),
    log: (line: string): void => {
      logs.push(line);
    },
    startCodex: startingInTurn(servers, started),
    startSdkBridge: (bridge: SdkBridgeOptions) => {
      bridged.resolve(bridge);
      return Promise.resolve(BRIDGE);
    },
    readRolloutTail: () => rollout.promise,
    ...(transcript !== undefined && { openTranscript: () => transcriptIn(transcript, kept.onRecord) }),
    ...(mappings !== undefined && { sessionMap: sessionMapIn(mappings) }),
  });
  const running = runCodexSession(deps, stdin.iterable);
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

/** Codex says where `step` of its one turn stands (`oneTurnCodex`). */
function notifyStep(server: FakeRpc, method: "item/started" | "item/completed", step: JsonRecord): void {
  notifyFrom(server, method, { threadId: "thread-1", turnId: "turn-1", item: step });
}

export type { CodexEventsWorld };
export { launchCodexWorld, notifyFrom, notifyStep, openCodexWorld, resultsOf, userLine };
