import { createAsyncQueue } from "./_acp-fake-queue.ts";
import type { ExistingTranscriptRef } from "./_acp-fake-stores.ts";
import {
  BRIDGE_URL_PREFIX,
  connectingRelayed,
  createFakeContextEdges,
  createFakeStores,
  type FakeContextOptions,
} from "./_acp-fake-stores.ts";
import type {
  AcpAnswer,
  AcpConnection,
  AcpSessionDeps,
  AcpSessionMapping,
  JsonRecord,
  JsonValue,
  SdkBridgeOptions,
  SdkMessageForwarder,
  SubagentWatchPort,
  TurnUsage,
  WakeupWatchPort,
} from "./acp.types.ts";
import { MODEL_PREFIX, parseClaudeArgs } from "./acp-args.policy.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { ConnectionLaunches } from "./acp-session-deps.types.ts";

// In-memory edge harness: fakes `agy acp`, the Desktop line stream, transcript storage, session records, and the clock.

const CLOCK_START_MS = 1_700_000_000_000;
const CLOCK_STEP_MS = 100;
/** Long enough for a look at the fake transcript, and short enough that no test waits on it. */
const FAKE_READ_SETTLE_MS = 5;

/** What the translator told `agy` in answer to one of its requests: a result, or a refusal with its code. */
type AgentReply =
  | { readonly id: JsonValue; readonly result: JsonRecord }
  | { readonly id: JsonValue; readonly code: number; readonly message: string };

interface FakeAgy {
  readonly connection: AcpConnection;
  readonly calls: { readonly method: string; readonly params: JsonRecord }[];
  /** Every answer the translator gave to a request `agy` made, in the order given. */
  readonly replies: AgentReply[];
  emit(message: JsonRecord): void;
  closeIncoming(): void;
}

interface LineStream {
  readonly iterable: AsyncIterable<string>;
  push(line: JsonRecord): void;
  /** A line exactly as written, JSON or not. */
  pushText(text: string): void;
  end(): void;
}

interface SessionHarness {
  readonly deps: AcpSessionDeps;
  readonly emitted: JsonRecord[];
  readonly transcriptLines: string[];
  readonly records: { readonly isBusy: boolean; readonly sessionId: string }[];
  readonly sessionMappings: Map<string, AcpSessionMapping>;
  readonly sessionMapWrites: Array<{ sessionId: string; mapping: AcpSessionMapping }>;
  wasRemoved(): boolean;
  /** `agy` lists a relayed server's tools on the loopback, as it does while it connects the server. */
  agyListsTools(serverName: string): void;
}

/** `agy` says as it starts that it names what each turn used (agy 1.6.2). */
const AGY_HELLO: JsonRecord = { agentCapabilities: { _meta: { antigravity: { turnUsage: true } } } };
const ROSTER_SESSION_ID = "agy-sess-1";
const ROSTER_RESULT: JsonRecord = {
  sessionId: ROSTER_SESSION_ID,
  configOptions: [
    {
      id: "model",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-argon", name: "Gemini 4 Argon" },
      ],
    },
    { id: "thought_level", currentValue: "medium", options: [{ value: "medium", name: "Medium" }] },
  ],
  models: { availableModels: [{ modelId: "gemini-4-neon-medium" }] },
};

function createFakeAgy(
  responder: (method: string, params: JsonRecord, agy: FakeAgy) => Promise<AcpAnswer> | AcpAnswer,
  launches?: ConnectionLaunches,
): FakeAgy {
  const calls: { readonly method: string; readonly params: JsonRecord }[] = [];
  const replies: AgentReply[] = [];
  const channel = createAsyncQueue<JsonRecord>();
  let nextId = 1;
  const fake: FakeAgy = {
    calls,
    replies,
    emit: channel.push,
    closeIncoming: channel.end,
    connection: {
      request: async (method: string, params: JsonRecord): Promise<AcpAnswer> => {
        calls.push({ method, params });
        return await responder(method, params, fake);
      },
      post: (method: string, params: JsonRecord): number => {
        calls.push({ method, params });
        const id = nextId;
        nextId += 1;
        return id;
      },
      notify: (method: string, params: JsonRecord): boolean => {
        calls.push({ method, params });
        return true;
      },
      notifyFlushed: (method: string, params: JsonRecord): Promise<boolean> =>
        Promise.resolve(fake.connection.notify(method, params)),
      respond: (id: JsonValue, result: JsonRecord): boolean => {
        replies.push({ id, result });
        return true;
      },
      refuse: (id: JsonValue, failure: { readonly code: number; readonly message: string }): boolean => {
        replies.push({ id, code: failure.code, message: failure.message });
        return true;
      },
      incoming: () => channel.iterable,
      lastWords: (): string => "",
      launches,
      close: channel.end,
    },
  };
  return fake;
}

function createLineStream(): LineStream {
  const queue = createAsyncQueue<string>();
  return {
    push: (line: JsonRecord): void => queue.push(JSON.stringify(line)),
    pushText: queue.push,
    end: queue.end,
    iterable: queue.iterable,
  };
}

interface HarnessOptions extends FakeContextOptions {
  readonly argv: readonly string[];
  readonly agy: FakeAgy;
  readonly existingTranscript?: string;
  /** A live transcript handle: `current` is re-read at each open, so a test may append turns between them. */
  readonly existingTranscriptRef?: ExistingTranscriptRef;
  readonly initialMappings?: ReadonlyMap<string, AcpSessionMapping>;
  readonly agyUsage?: TurnUsage;
  readonly subagentWatch?: SubagentWatchPort;
  readonly wakeupWatch?: WakeupWatchPort;
  readonly unsolicitedIdleMs?: number;
  /** How long a message waits for its read after an answer that settles nothing; a few milliseconds unless given. */
  readonly readSettleMs?: number;
  onBridgeForward?(forward: SdkMessageForwarder): void;
  /** `false` when `agy` connects none of the relayed servers it is handed. */
  readonly isRelayedListedOnOpen?: boolean;
}

/** `agy` lists a relayed server's tools; the loopback answers from Desktop's manifest. */
function listedByAgy(bridged: SdkBridgeOptions | undefined, serverName: string): void {
  bridged?.onToolsListed?.(serverName, bridged.manifestOf?.(serverName)?.toolsListResult ?? { tools: [] });
}

function createSessionHarness(options: HarnessOptions): SessionHarness {
  const emitted: JsonRecord[] = [];
  const stores = createFakeStores(options);
  let idCounter = 1;
  let clock: number = CLOCK_START_MS;
  let bridged: SdkBridgeOptions | undefined;
  const deps: AcpSessionDeps = {
    cwd: "/workspace/project",
    prefix: MODEL_PREFIX,
    launch: parseClaudeArgs(options.argv),
    now: () => {
      clock += CLOCK_STEP_MS;
      return clock;
    },
    uuid: (): string => {
      idCounter += 1;
      return `uuid-${idCounter - 1}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startAgy: () =>
      Promise.resolve({
        connection: connectingRelayed(options.agy.connection, {
          isListed: options.isRelayedListedOnOpen !== false,
          listed: (serverName: string) => listedByAgy(bridged, serverName),
        }),
        reason: "",
      }),
    startSdkBridge: (bridgeOptions: SdkBridgeOptions) => {
      bridged = bridgeOptions;
      options.onBridgeForward?.((serverName, message) => bridgeOptions.forward(serverName, message));
      return Promise.resolve({
        urlPrefix: BRIDGE_URL_PREFIX,
        token: "test-bridge-token",
        close: (): void => undefined,
      });
    },
    openTranscript: stores.openTranscript,
    openSessionRecord: stores.openSessionRecord,
    sessionMap: stores.sessionMap,
    readAgyUsage: () => Promise.resolve(options.agyUsage),
    subagentWatch: options.subagentWatch,
    wakeupWatch: options.wakeupWatch,
    unsolicitedIdleMs: options.unsolicitedIdleMs,
    readSettleMs: options.readSettleMs ?? FAKE_READ_SETTLE_MS,
    ...createFakeContextEdges(options),
  };
  return {
    deps,
    emitted,
    transcriptLines: stores.transcriptLines,
    records: stores.records,
    sessionMappings: stores.sessionMappings,
    sessionMapWrites: stores.sessionMapWrites,
    wasRemoved: stores.wasRemoved,
    agyListsTools: (serverName: string): void => listedByAgy(bridged, serverName),
  };
}

/** The action id on the most recent row Desktop received for this tool use. */
function taskRowId(emitted: readonly JsonRecord[], toolUseId: string): string {
  const row = emitted.findLast((line) => line.subtype === "task_started" && line.tool_use_id === toolUseId);
  const id = stringField(row, "task_id");
  if (id === undefined) {
    throw new Error(`No Desktop task row for ${toolUseId}`);
  }
  return id;
}

function findControlReply(emitted: readonly JsonRecord[], requestId: string): JsonRecord | undefined {
  return emitted.find(
    (line) =>
      stringField(line, "type") === "control_response" &&
      stringField(recordField(line, "response"), "request_id") === requestId,
  );
}

function findMcpRequestId(emitted: readonly JsonRecord[]): string | undefined {
  return stringField(
    emitted.find(
      (line) =>
        stringField(line, "type") === "control_request" &&
        stringField(recordField(line, "request"), "subtype") === "mcp_message",
    ),
    "request_id",
  );
}

function parsedRecord(raw: string | undefined): JsonRecord | undefined {
  if (raw !== undefined) {
    const parsed: unknown = JSON.parse(raw);
    if (isJsonRecord(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function controlLine(requestId: string, request: JsonRecord): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", requestId],
    ["request", request],
  ]);
}

function updateEnvelope(update: JsonRecord): JsonRecord {
  return { jsonrpc: "2.0", method: "session/update", params: { update } };
}

export type { AgentReply, FakeAgy, LineStream, SessionHarness };
export {
  AGY_HELLO,
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  findMcpRequestId,
  parsedRecord,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
  taskRowId,
  updateEnvelope,
};
