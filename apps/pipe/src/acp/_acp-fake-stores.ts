import type {
  AcpAnswer,
  AcpConnection,
  AcpSessionDeps,
  AcpSessionMapping,
  JsonRecord,
  SubagentStepEvent,
  SubagentWatcher,
  SubagentWatchPort,
  WakeupTranscriptStep,
  WakeupWatcher,
  WakeupWatchPort,
} from "./acp.types.ts";
import type { AgyCatalogServer, AgyTranscriptHead, MemoryFileText } from "./acp-context.types.ts";
import { arrayField, isJsonRecord, stringField } from "./acp-json.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";
import { mappingAfterWrite } from "./acp-pinned-servers.policy.ts";
import { subagentStepsFromChunk } from "./acp-subagent-transcript.policy.ts";

/*
 * In-memory transcript, session-record, session-map, subagent-watch, wakeup-watch, and `agy` context fakes (its
 * transcript head, MCP catalog, rule files and kept baselines) for ACP tests.
 */

interface FakeSubagentControl {
  readonly port: SubagentWatchPort;
  discover(taskId: string, conversationId: string): void;
  timeout(taskId: string): void;
  step(taskId: string, event: SubagentStepEvent): void;
  /** `agy` appends `jsonl` to the subagent's transcript: its steps are read as the real watcher reads them. */
  transcript(taskId: string, jsonl: string): void;
  boundId(taskId: string): string | undefined;
  isClaimed(taskId: string, conversationId: string): boolean;
  isStopped(taskId: string): boolean;
}

interface FakeSubagentHandle {
  isConversationClaimed?: ((id: string) => boolean) | undefined;
  onConversationId?: ((id: string) => void) | undefined;
  onDiscoveryTimeout?: (() => void) | undefined;
  onStep(event: SubagentStepEvent): void;
  mcpServerNames(): readonly string[];
  boundId: string | undefined;
  isStopped: boolean;
}

function createFakeSubagentWatch(): FakeSubagentControl {
  const handles = new Map<string, FakeSubagentHandle>();
  return {
    port: {
      watch: (options: Parameters<SubagentWatchPort["watch"]>[0]): SubagentWatcher => {
        const entry: FakeSubagentHandle = {
          isConversationClaimed: options.isConversationClaimed,
          onConversationId: options.onConversationId,
          onDiscoveryTimeout: options.onDiscoveryTimeout,
          onStep: options.onStep,
          mcpServerNames: options.mcpServerNames,
          boundId: undefined,
          isStopped: false,
        };
        handles.set(options.taskId, entry);
        return {
          bindConversationId: (conversationId: string | undefined): void => {
            entry.boundId = conversationId;
          },
          stop: (): void => {
            entry.isStopped = true;
          },
        };
      },
    },
    discover: (taskId: string, conversationId: string): void => {
      handles.get(taskId)?.onConversationId?.(conversationId);
    },
    timeout: (taskId: string): void => {
      const entry = handles.get(taskId);
      if (entry !== undefined) {
        entry.onDiscoveryTimeout?.();
      }
    },
    step: (taskId: string, event: SubagentStepEvent): void => {
      handles.get(taskId)?.onStep(event);
    },
    transcript: (taskId: string, jsonl: string): void => {
      const entry = handles.get(taskId);
      for (const event of subagentStepsFromChunk(jsonl, entry?.mcpServerNames() ?? [])) {
        entry?.onStep(event);
      }
    },
    boundId: (taskId: string): string | undefined => handles.get(taskId)?.boundId,
    isClaimed: (taskId: string, conversationId: string): boolean =>
      handles.get(taskId)?.isConversationClaimed?.(conversationId) === true,
    isStopped: (taskId: string): boolean => handles.get(taskId)?.isStopped === true,
  };
}

/**
 * `agy`'s transcript as the bridge watches it. `emit` is a step the watcher has already seen; `write` is one `agy`
 * wrote that the watcher sees at its next look, as a real step is until the file is read; `holdLooks` keeps every look
 * waiting until released, as a real one takes time.
 */
function createFakeWakeupWatch(): {
  readonly port: WakeupWatchPort;
  emit(step: WakeupTranscriptStep): void;
  write(step: WakeupTranscriptStep): void;
  holdLooks(): () => void;
} {
  let sink: ((step: WakeupTranscriptStep) => void) | undefined;
  let held: Promise<void> | undefined;
  let hasBaseline = false;
  const written: WakeupTranscriptStep[] = [];
  const look = async (isAfterTurn: boolean): Promise<void> => {
    await held;
    if (!hasBaseline) {
      // The real watcher's first look takes the end of the file as its start, and no look before it reads anything.
      hasBaseline = isAfterTurn;
      written.length = 0;
      return;
    }
    for (const step of written.splice(0)) {
      // The look after a turn passes over that turn's own replies and results, which the turn already drew.
      const isResult =
        step.kind === "tool_result" && step.status !== "RUNNING" && step.subagentConversationId === undefined;
      const isTurnsOwn = step.kind === "planner" || step.kind === "retry_note" || isResult;
      if (!(isAfterTurn && isTurnsOwn)) {
        sink?.(step);
      }
    }
  };
  return {
    emit: (step: WakeupTranscriptStep): void => {
      sink?.(step);
    },
    write: (step: WakeupTranscriptStep): void => {
      written.push(step);
    },
    holdLooks: (): (() => void) => {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return (): void => {
        held = undefined;
        gate.resolve();
      };
    },
    port: {
      watch: (options: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => {
        sink = options.onStep;
        hasBaseline = false;
        return {
          resumeFromEnd: (): Promise<void> => look(true),
          pollNow: (): Promise<void> => look(false),
          stop: (): void => {
            sink = undefined;
          },
        };
      },
    },
  };
}

interface FakeStores {
  readonly transcriptLines: string[];
  readonly records: { readonly isBusy: boolean; readonly sessionId: string }[];
  readonly sessionMappings: Map<string, AcpSessionMapping>;
  readonly sessionMapWrites: Array<{ sessionId: string; mapping: AcpSessionMapping }>;
  wasRemoved(): boolean;
  readonly openTranscript: AcpSessionDeps["openTranscript"];
  readonly openSessionRecord: AcpSessionDeps["openSessionRecord"];
  readonly sessionMap: NonNullable<AcpSessionDeps["sessionMap"]>;
}

/** A read of the transcript edge whose contents a test may move between a session's opens (e.g. a new turn). */
interface ExistingTranscriptRef {
  current: string | undefined;
}

function createFakeStores(options: {
  readonly existingTranscript?: string;
  readonly initialMappings?: ReadonlyMap<string, AcpSessionMapping>;
  readonly existingTranscriptRef?: ExistingTranscriptRef;
}): FakeStores {
  const transcriptLines: string[] = [];
  const records: { readonly isBusy: boolean; readonly sessionId: string }[] = [];
  const sessionMappings = new Map<string, AcpSessionMapping>(options.initialMappings ?? []);
  const sessionMapWrites: Array<{ sessionId: string; mapping: AcpSessionMapping }> = [];
  let isRemoved = false;
  return {
    transcriptLines,
    records,
    sessionMappings,
    sessionMapWrites,
    wasRemoved: (): boolean => isRemoved,
    openTranscript: () => ({
      readExisting: () =>
        Promise.resolve(options.existingTranscriptRef?.current ?? options.existingTranscript),
      appendLine: (line: string): Promise<void> => {
        transcriptLines.push(line);
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({
      write: (input: { readonly isBusy: boolean; readonly sessionId: string }): Promise<void> => {
        records.push(input);
        return Promise.resolve();
      },
      remove: (): Promise<void> => {
        isRemoved = true;
        return Promise.resolve();
      },
    }),
    sessionMap: {
      read: (sessionId: string) => Promise.resolve(sessionMappings.get(sessionId)),
      write: (sessionId: string, mapping: AcpSessionMapping): Promise<void> => {
        sessionMapWrites.push({ sessionId, mapping });
        sessionMappings.set(sessionId, mappingAfterWrite(sessionMappings.get(sessionId), mapping));
        return Promise.resolve();
      },
    },
  };
}

interface FakeContextOptions {
  readonly agyTranscriptHead?: AgyTranscriptHead;
  readonly agyCatalog?: readonly AgyCatalogServer[];
  readonly agyRuleFiles?: readonly MemoryFileText[];
  readonly compactAt?: number;
  readonly contextBaselines?: Map<string, number>;
  readonly ownMcpServers?: readonly OwnMcpServer[];
  readonly claudeMemory?: readonly MemoryFileText[];
}

/** The folders `agy` wrote, named as it names them, looked up by the names Desktop and `agy`'s config give. */
function catalogOf(
  folders: readonly AgyCatalogServer[],
  names: readonly string[],
): readonly AgyCatalogServer[] {
  return names.flatMap((name) => {
    const folder = folders.find((server) => server.name === agyCatalogNameOf(name));
    if (folder === undefined) {
      return [];
    }
    return [{ ...folder, name }];
  });
}

/**
 * What `agy` has on disk for `get_context_usage` and `mcp_status`, as the options give it: a catalog, when given, is
 * keyed by folder as `agy` names it and read each time, so a test can write a folder later; with none, nothing is
 * read back.
 */
function createFakeContextEdges(options: FakeContextOptions): Partial<AcpSessionDeps> {
  const baselines = options.contextBaselines ?? new Map<string, number>();
  const { agyCatalog, agyRuleFiles, agyTranscriptHead } = options;
  return {
    compactAt: options.compactAt,
    ownMcpServers: options.ownMcpServers,
    contextBaselines: {
      read: (agySessionId: string) => Promise.resolve(baselines.get(agySessionId)),
      write: (agySessionId: string, tokens: number): Promise<void> => {
        baselines.set(agySessionId, tokens);
        return Promise.resolve();
      },
    },
    readAgyTranscriptHead: () => Promise.resolve(agyTranscriptHead),
    readAgyRuleFiles: () => Promise.resolve(agyRuleFiles ?? []),
    readClaudeMemory: () => Promise.resolve(options.claudeMemory ?? []),
    ...(agyCatalog !== undefined && {
      readAgyCatalog: (names: readonly string[]) => Promise.resolve(catalogOf(agyCatalog, names)),
    }),
  };
}

const BRIDGE_URL_PREFIX = "http://127.0.0.1:41000/mcp";

/**
 * `agy` connects every relayed server `session/new` hands it before answering, listing its tools on the loopback, and
 * no more on a `session/resume` in the same process, which answers before it connects what it adds.
 */
function connectingRelayed(
  connection: AcpConnection,
  options: { readonly isListed: boolean; listed(serverName: string): void },
): AcpConnection {
  if (!options.isListed) {
    return connection;
  }
  return {
    ...connection,
    request: (method: string, params: JsonRecord): Promise<AcpAnswer> => {
      if (method === "session/new") {
        for (const server of arrayField(params, "mcpServers").filter(isJsonRecord)) {
          if (stringField(server, "url")?.startsWith(`${BRIDGE_URL_PREFIX}/`) === true) {
            options.listed(stringField(server, "name") ?? "");
          }
        }
      }
      return connection.request(method, params);
    },
  };
}

export type { ExistingTranscriptRef, FakeContextOptions, FakeStores, FakeSubagentControl };
export {
  BRIDGE_URL_PREFIX,
  connectingRelayed,
  createFakeContextEdges,
  createFakeStores,
  createFakeSubagentWatch,
  createFakeWakeupWatch,
};
