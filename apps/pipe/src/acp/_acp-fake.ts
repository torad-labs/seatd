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

/*
 * In-memory edge harness for `acp-session.service.test.ts`: fakes `agy acp`, Desktop's stdin line stream,
 * transcript storage, session records, and clock with zero real I/O.
 */

const CLOCK_START_MS = 1_700_000_000_000;
const CLOCK_STEP_MS = 100;
/** Long enough for a look at the fake transcript, and short enough that no test waits on it. */
const FAKE_READ_SETTLE_MS = 5;

interface FakeAgy {
  readonly connection: AcpConnection;
  readonly calls: { readonly method: string; readonly params: JsonRecord }[];
  emit(message: JsonRecord): void;
  closeIncoming(): void;
}

interface LineStream {
  readonly iterable: AsyncIterable<string>;
  push(line: JsonRecord): void;
  end(): void;
}

interface SessionHarness {
  readonly deps: AcpSessionDeps;
  readonly emitted: JsonRecord[];
  readonly transcriptLines: string[];
  readonly records: { readonly isBusy: boolean; readonly sessionId: string }[];
  readonly sessionMappings: Map<string, AcpSessionMapping>;
  wasRemoved(): boolean;
  /** `agy` lists a relayed server's tools on the loopback, as it does while it connects the server. */
  agyListsTools(serverName: string): void;
}

const ROSTER_RESULT: JsonRecord = {
  sessionId: "agy-sess-1",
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

function createAsyncQueue<T>(): {
  readonly iterable: AsyncIterable<T>;
  push(value: T): void;
  end(): void;
} {
  const queue: T[] = [];
  let waiter: PromiseWithResolvers<IteratorResult<T>> | undefined;
  let isClosed = false;
  return {
    push: (value: T): void => {
      if (waiter !== undefined) {
        const target = waiter;
        waiter = undefined;
        target.resolve({ value, done: false });
        return;
      }
      queue.push(value);
    },
    end: (): void => {
      isClosed = true;
      if (waiter !== undefined) {
        const target = waiter;
        waiter = undefined;
        target.resolve({ value: undefined, done: true });
      }
    },
    iterable: {
      [Symbol.asyncIterator]: (): AsyncIterator<T> => ({
        next: (): Promise<IteratorResult<T>> => {
          const buffered = queue.shift();
          if (buffered !== undefined) {
            return Promise.resolve({ value: buffered, done: false });
          }
          if (isClosed) {
            return Promise.resolve({ value: undefined, done: true });
          }
          const nextWaiter = Promise.withResolvers<IteratorResult<T>>();
          waiter = nextWaiter;
          return nextWaiter.promise;
        },
      }),
    },
  };
}

function createFakeAgy(
  responder: (method: string, params: JsonRecord, agy: FakeAgy) => Promise<AcpAnswer> | AcpAnswer,
): FakeAgy {
  const calls: { readonly method: string; readonly params: JsonRecord }[] = [];
  const channel = createAsyncQueue<JsonRecord>();
  let nextId = 1;
  const fake: FakeAgy = {
    calls,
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
      respond: (_id: JsonValue, _result: JsonRecord): boolean => true,
      refuse: (_id: JsonValue, _failure: { readonly code: number; readonly message: string }): boolean =>
        true,
      incoming: () => channel.iterable,
      lastWords: (): string => "",
      close: channel.end,
    },
  };
  return fake;
}

function createLineStream(): LineStream {
  const queue = createAsyncQueue<string>();
  return {
    push: (line: JsonRecord): void => queue.push(JSON.stringify(line)),
    end: queue.end,
    iterable: queue.iterable,
  };
}

interface HarnessOptions extends FakeContextOptions {
  readonly argv: readonly string[];
  readonly agy: FakeAgy;
  readonly existingTranscript?: string;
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
      options.onBridgeForward?.((serverName: string, message: JsonRecord) =>
        bridgeOptions.forward(serverName, message),
      );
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
    wasRemoved: stores.wasRemoved,
    agyListsTools: (serverName: string): void => listedByAgy(bridged, serverName),
  };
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

export type { FakeAgy, LineStream, SessionHarness };
export {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  findMcpRequestId,
  parsedRecord,
  ROSTER_RESULT,
  updateEnvelope,
};
