import { asideAgy, type FakeAgy, ROSTER } from "./_acp-fake-connection.ts";
import { createAsyncQueue } from "./_acp-fake-queue.ts";
import type { ExistingTranscriptRef } from "./_acp-fake-stores.ts";
import {
  BRIDGE_URL_PREFIX,
  connectingRelayed,
  createFakeContextEdges,
  createFakeStores,
  type FakeContextOptions,
} from "./_acp-fake-stores.ts";
import { rowsShownOf } from "./_acp-task-rows.ts";
import type {
  AcpMcpServer,
  AcpSessionDeps,
  AcpSessionMapping,
  AgyRoster,
  JsonRecord,
  SdkBridgeOptions,
  SdkMessageForwarder,
  SubagentWatchPort,
  TurnUsage,
  WakeupWatchPort,
} from "./acp.types.ts";
import { MODEL_PREFIX, parseClaudeArgs } from "./acp-args.policy.ts";
import { hooksListingOf } from "./acp-hooks-listing.policy.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

// In-memory edge harness: fakes `agy`, the Desktop line stream, transcript storage, session records, and the clock.

const CLOCK_START_MS = 1_700_000_000_000;
const CLOCK_STEP_MS = 100;
/** Long enough for a look at the fake transcript, and short enough that no test waits on it. */
const FAKE_READ_SETTLE_MS = 5;

/** Every folder is one the person trusts, and no path's real form can be read, unless a test says otherwise. */
const EVERY_FOLDER: Pick<AcpSessionDeps, "workFolders" | "realPlaceOf"> = {
  workFolders: {
    find: (path: string) => Promise.resolve(path),
    isTrusted: () => Promise.resolve(true),
    moveSession: (): void => undefined,
  },
  realPlaceOf: (): undefined => undefined,
};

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
  /** What the session logged, a line each. */
  readonly logs: readonly string[];
  readonly transcriptLines: string[];
  readonly records: { readonly isBusy: boolean; readonly sessionId: string }[];
  readonly sessionMappings: Map<string, AcpSessionMapping>;
  readonly sessionMapWrites: Array<{ sessionId: string; mapping: AcpSessionMapping }>;
  /** The servers registered in the folder `agy` reads, each time they were written. */
  readonly registrations: readonly (readonly AcpMcpServer[])[];
  wasRemoved(): boolean;
  /** `agy` lists a relayed server's tools on the loopback, as it does while it connects the server. */
  agyListsTools(serverName: string): void;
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
  /** The next `agy` started beside the session's own; one that gives a short answer unless given. */
  aside?(): FakeAgy;
  readonly existingTranscript?: string;
  /** A live transcript handle: `current` is re-read at each open, so a test may append turns between them. */
  readonly existingTranscriptRef?: ExistingTranscriptRef;
  readonly initialMappings?: ReadonlyMap<string, AcpSessionMapping>;
  readonly agyUsage?: TurnUsage;
  /** The models `agy` serves. */
  readonly roster?: AgyRoster;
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
  const page = bridged?.manifestOf?.(serverName)?.toolsListResult ?? { tools: [] };
  bridged?.onToolsListed?.(serverName, { page, hasCursor: false });
}

/** A clock that moves with each look at it, and ids in the order they are asked for. */
function countingEdges(): Pick<AcpSessionDeps, "now" | "uuid"> {
  let ids = 0;
  let clock: number = CLOCK_START_MS;
  return {
    now: (): number => {
      clock += CLOCK_STEP_MS;
      return clock;
    },
    uuid: (): string => {
      ids += 1;
      return `uuid-${ids}`;
    },
  };
}

/** Starts the session's own `agy`, or the next beside it. */
function startingAgy(
  options: HarnessOptions,
  servers: Pick<Parameters<typeof connectingRelayed>[1], "registered" | "listed">,
): AcpSessionDeps["startAgy"] {
  return ({ isAside }: Parameters<AcpSessionDeps["startAgy"]>[0]) => {
    if (isAside === true) {
      return { connection: (options.aside?.() ?? asideAgy("Said aside")).connection, reason: "" };
    }
    const isListed = options.isRelayedListedOnOpen !== false;
    return { connection: connectingRelayed(options.agy.connection, { ...servers, isListed }), reason: "" };
  };
}

function createSessionHarness(options: HarnessOptions): SessionHarness {
  const emitted: JsonRecord[] = [];
  const logs: string[] = [];
  const stores = createFakeStores(options);
  let bridged: SdkBridgeOptions | undefined;
  const registrations: (readonly AcpMcpServer[])[] = [];
  const deps: AcpSessionDeps = {
    cwd: "/workspace/project",
    prefix: MODEL_PREFIX,
    launch: parseClaudeArgs(options.argv),
    ...countingEdges(),
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (line: string): void => {
      logs.push(line);
    },
    startAgy: startingAgy(options, {
      registered: () => registrations.at(-1) ?? [],
      listed: (serverName: string) => listedByAgy(bridged, serverName),
    }),
    hooksListing: hooksListingOf([]),
    ...EVERY_FOLDER,
    agyRegistration: {
      write: (servers: readonly AcpMcpServer[]): void => {
        registrations.push(servers);
      },
    },
    readAgyRoster: () => Promise.resolve(options.roster ?? ROSTER),
    startSdkBridge: (bridgeOptions: SdkBridgeOptions) => {
      bridged = bridgeOptions;
      options.onBridgeForward?.(bridgeOptions.forward);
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
    logs,
    transcriptLines: stores.transcriptLines,
    records: stores.records,
    sessionMappings: stores.sessionMappings,
    sessionMapWrites: stores.sessionMapWrites,
    registrations,
    wasRemoved: stores.wasRemoved,
    agyListsTools: (serverName: string): void => listedByAgy(bridged, serverName),
  };
}

/** The action id on the most recent row Desktop received for this tool use, or for this task `agy` left of one. */
function taskRowId(emitted: readonly JsonRecord[], toolUseId: string): string {
  const id = rowsShownOf(emitted, toolUseId).at(-1);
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

/** Why the message `uuid` left the queue, each time a transcript's `lines` say it did. */
function removalReasonsIn(lines: readonly string[], uuid: string): readonly (string | undefined)[] {
  return lines
    .map((line) => parsedRecord(line))
    .filter(
      (row) => row?.type === "queue-operation" && row.operation === "remove" && row.commandUuid === uuid,
    )
    .map((row) => stringField(row, "reason"));
}

/** The JSON record on `line`, or a failed test. */
function recordOf(line: string): JsonRecord {
  const record = parsedRecord(line);
  if (record === undefined) {
    throw new Error("the relay line is not a JSON record");
  }
  return record;
}

/** What Desktop is told of each message it sent, as `state:uuid`, in order. */
function lifecycleOf(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .filter((frame) => stringField(frame, "type") === "command_lifecycle")
    .map((frame) => `${stringField(frame, "state")}:${stringField(frame, "command_uuid")}`);
}

function controlLine(requestId: string, request: JsonRecord): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", requestId],
    ["request", request],
  ]);
}

export type { LineStream, SessionHarness };
export {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  findMcpRequestId,
  lifecycleOf,
  parsedRecord,
  recordOf,
  removalReasonsIn,
  taskRowId,
};
