import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import type { CheckpointStep } from "./acp-compaction.types.ts";
import type { DeliveryEdges } from "./acp-delivery.types.ts";
import type { InteractionObserver } from "./acp-interaction-work.types.ts";
import type { JsonRecord } from "./acp-json.types.ts";
import type { AppliedMcpServer } from "./acp-mcp-status.types.ts";
import type { AcpMcpServer } from "./acp-mcp-transport.types.ts";
import type { SdkBridgeHandle, SdkBridgeOptions, SdkMcpManifest } from "./acp-sdk-bridge.types.ts";
import type { PressQueue, SendNowRows } from "./acp-send-now.types.ts";
import type { AcpSessionEdges } from "./acp-session-deps.types.ts";
import type { AgyCommand, DiscoveredSkills } from "./acp-skills.types.ts";
import type { SubagentWatchPort } from "./acp-subagent.types.ts";
import type { AgyConnection } from "./agy-connection.types.ts";

/*
 * Shapes for `seatd-pipe --agy` (Claude Desktop stream-json <-> `agy`'s driver): protocol records, parsed CLI
 * flags, normalized MCP server entries, tool cards, and the edge ports that isolate I/O so the session logic is pure.
 */

interface AgyModelEntry {
  readonly id: string;
  readonly label: string;
  readonly efforts: readonly string[];
  readonly defaultEffort: string | undefined;
}

interface AgyRoster {
  readonly models: readonly AgyModelEntry[];
  readonly contextWindow: number;
}

/** The tools Desktop has answered for before the session began: each rule as Desktop wrote it. */
interface ToolRules {
  readonly allowed: readonly string[];
  readonly refused: readonly string[];
}

interface ClaudeLaunchArgs {
  readonly model: string | undefined;
  /** The session it goes on with; none for one that forks, until its copy is made (`acp-fork.service.ts`). */
  readonly resume: string | undefined;
  readonly sessionId: string | undefined;
  /** The session it begins another from, and the last message it keeps of it; all of them when none is named. */
  readonly fork?: { readonly from: string; readonly through: string | undefined } | undefined;
  readonly permissionMode: string;
  readonly effort: string | undefined;
  readonly addDirs: readonly string[];
  readonly version: string;
  readonly mcpConfigs?: readonly string[] | undefined;
  readonly toolRules?: ToolRules | undefined;
}

interface ParsedMcpServers {
  readonly external: readonly AcpMcpServer[];
  readonly sdkNames: readonly string[];
  readonly allNames: readonly string[];
  readonly manifests: ReadonlyMap<string, SdkMcpManifest>;
}

/** The servers one of Desktop's requests asks for, and why each entry that is no server is none, by its name. */
interface RequestedMcpServers extends ParsedMcpServers {
  readonly errors: Readonly<Record<string, string>>;
}

interface SessionLook {
  readonly capabilities?: readonly string[];
  readonly cwd: string;
  readonly model: string;
  readonly permissionMode: string;
  readonly commands: readonly AgyCommand[];
  readonly version: string;
  readonly mcpServers: readonly AppliedMcpServer[];
  readonly skills?: readonly string[] | undefined;
}

interface TurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly cacheReadInputTokens: number;
}

interface TurnEnd {
  /** The input this turn answers; null declares a self-turn, distinct from a program that supplies no attribution. */
  readonly userMessageUuid?: string | null;
  readonly stopReason: string | undefined;
  readonly error: string | undefined;
  /** Whether a tool call the turn started was still running when it ended; read only for a stopped turn. */
  readonly isToolCut?: boolean | undefined;
  readonly durationMs: number;
  readonly usage: TurnUsage;
  /** Only the provider's prompt total is spend. Desktop's usage can repeat a context or transcript sample. */
  readonly promptTokens?: number | undefined;
  readonly contextTokens?: number | undefined;
  readonly model: string;
  readonly window: number;
}

interface TranscriptStore {
  readExisting(): Promise<string | undefined>;
  appendLine(line: string, options?: { readonly isRequired?: boolean }): Promise<void>;
}

interface UserSessionTitle {
  readonly name: string;
  readonly since: number;
}

interface SessionRecordStore {
  setPeerSocket?(path: string): void;
  rename?(title: UserSessionTitle): Promise<void>;
  write(options: {
    readonly isBusy: boolean;
    readonly sessionId: string;
    readonly userTitle?: UserSessionTitle | undefined;
  }): Promise<void>;
  remove(): Promise<void>;
  /** `remove`, done synchronously and waiting for no write, for a forced exit. */
  removeSync?(): void;
}

/** Work a session can have under way: a prompt being answered, and a turn `agy` began on its own. */
type SessionWork = "prompt" | "wakeup";

/** A session's hold on its record, which says busy while any of its work is under way. */
interface SessionRecord {
  setPeerSocket(path: string): void;
  rename(title: UserSessionTitle): Promise<void>;
  /** Says which session the record is for. Its status stays what the work under way makes it. */
  identify(session: {
    readonly sessionId: string;
    readonly userTitle?: UserSessionTitle | undefined;
  }): Promise<void>;
  setWorking(work: SessionWork, isUnderWay: boolean): Promise<void>;
  remove(): Promise<void>;
  /** `remove`, done synchronously and waiting for no write, for a forced exit. */
  removeSync(): void;
}

interface AcpSessionMapping {
  readonly agySessionId: string;
  readonly lastSyncedUuid: string | null;
  /** The drawer may advance on a self-turn before the first handoff reaches the model. Replay from here until told. */
  readonly pendingHistoryAfter?: string | null | undefined;
  /**
   * Whether `agy`'s conversation was created holding MCP servers handed over ACP by an older seatd, which it keeps
   * for good (`acp-pinned-servers.policy.ts`); absent when nothing recorded it.
   */
  readonly hasPinnedServers?: boolean | undefined;
}

interface AcpSessionMapStore {
  read(sessionId: string): Promise<AcpSessionMapping | undefined>;
  write(sessionId: string, mapping: AcpSessionMapping): Promise<void>;
}

interface WakeupToolCall {
  readonly name: string;
  readonly input: JsonRecord;
}

type WakeupTranscriptStep =
  | {
      readonly kind: "wakeup_message";
      readonly stepIndex?: number | undefined;
      readonly sender: string | undefined;
      readonly taskId: string | undefined;
      readonly status: "completed" | "failed" | "stopped" | "running";
      readonly summary: string;
    }
  | {
      readonly kind: "planner";
      readonly stepIndex?: number | undefined;
      readonly thinking: string;
      readonly content: string;
      /** Only the short transcript preview is available. It cannot complete a streamed reply. */
      readonly isTruncated?: boolean | undefined;
      readonly toolCalls: readonly WakeupToolCall[];
      readonly usage: TurnUsage | undefined;
      /** True for an attempt `agy` threw away and tries again: it failed, or held nothing. Never its reply. */
      readonly isDiscarded?: boolean | undefined;
    }
  | {
      readonly kind: "tool_result";
      readonly stepIndex?: number | undefined;
      readonly status: "DONE" | "RUNNING" | "ERROR" | "CANCELLED";
      readonly content: string;
      readonly isTruncated?: boolean | undefined;
      readonly backgroundTaskId: string | undefined;
      readonly backgroundDescription: string | undefined;
      readonly subagentConversationId?: string | undefined;
    }
  | {
      readonly kind: "user_input";
      readonly stepIndex?: number | undefined;
      /** What `agy` wrote that it read, wrappers and all; absent where the step did not carry it. */
      readonly content?: string | undefined;
      /** True when `agy` cut `content` short, which it does to a long message: part of the text, not the text. */
      readonly isTruncated?: boolean | undefined;
    }
  | CheckpointStep
  /** `agy`'s note that a model call or a reply attempt failed. It may try again after it, or give up. */
  | { readonly kind: "retry_note"; readonly stepIndex?: number | undefined };

type PlannerStep = Extract<WakeupTranscriptStep, { readonly kind: "planner" }>;
type ToolResultStep = Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>;

interface WakeupWatcher {
  resumeFromEnd(): Promise<void>;
  pollNow?(): Promise<void>;
  stop(): void;
}

interface WakeupWatchPort {
  watch(options: { readonly agySessionId: string; onStep(step: WakeupTranscriptStep): void }): WakeupWatcher;
}

interface AcpSessionDeps extends AcpSessionEdges, DeliveryEdges {
  readonly hostSessionId?: string | undefined;
  readonly cwd: string;
  readonly prefix: string;
  readonly launch: ClaudeLaunchArgs;
  readonly pid?: number | undefined;
  now(): number;
  uuid(): string;
  writeLine(line: JsonRecord): void;
  log(line: string): void;
  /**
   * A connection to `agy`, which runs once a conversation is opened; or why there is none. One that `isAside` answers
   * beside the session's own, with none of its folders or MCP servers and in a folder that goes with it.
   */
  startAgy(options: { readonly hookEnv: Readonly<Record<string, string>>; readonly isAside?: boolean }): {
    readonly connection: AgyConnection | undefined;
    readonly reason: string;
  };
  startSdkBridge(options: SdkBridgeOptions): Promise<SdkBridgeHandle>;
  openTranscript(sessionId: string): TranscriptStore;
  openSessionRecord(sessionId: string): SessionRecordStore;
  readonly sessionMap?: AcpSessionMapStore;
  /** The models `agy` serves, by its own names for them; `isFresh` for those it serves now, not when first asked. */
  readAgyRoster(options?: { readonly isFresh: boolean }): Promise<AgyRoster>;
  readAgyUsage?(agySessionId: string): Promise<TurnUsage | undefined>;
  /**
   * A path's real form, symbolic links followed through its longest existing part; undefined when it cannot be read,
   * and then no path or folder rule lets a call that names it through (`acp-permission-rules.policy.ts`).
   */
  realPlaceOf(path: string): string | undefined;
  /** The home folder `~/` rules and folders name; without it they are not understood. */
  readonly home?: string | undefined;
  discoverSkills?(): Promise<DiscoveredSkills>;
  readonly subagentWatch?: SubagentWatchPort | undefined;
  readonly wakeupWatch?: WakeupWatchPort | undefined;
  readonly unsolicitedIdleMs?: number | undefined;
  /**
   * The clock the session's waits run on: idle and reply settles, discarded-attempt retry, roster settle, inbox
   * cancel and read waits, immediate-reply grace, open gate, forwarded MCP call timeout, stop settles, hook shutdown
   * budget, and subagent cancel deadlines. The system's when none is given; tests move a manual one.
   */
  readonly turnTimer?: PipeTimer | undefined;
  /** How long (ms) a turn waits for `agy` to try again after it threw an attempt at its reply away. */
  readonly retryWaitMs?: number | undefined;
  /**
   * The rows Send now is decided by (`acp-send-now.policy.ts`); its one table, `SEND_NOW_ROWS`, when unset. A test of
   * the Send now checker gives a copy with one row changed, decided by the same code.
   */
  readonly sendNowRows?: SendNowRows | undefined;
  observeSendNow?(id: string, snapshot: PressQueue): void;
  /**
   * Where the session's interaction facts go (`acp-interaction.types.ts`); none keeps them nowhere. The facts never
   * change what Desktop is told.
   */
  readonly observeInteraction?: InteractionObserver | undefined;
}

export type { McpRegistration } from "./acp-delivery.types.ts";
export type { JsonRecord, JsonValue } from "./acp-json.types.ts";
export type { AcpMcpServer, NameValuePair, RemoteMcpServer } from "./acp-mcp-transport.types.ts";
export type {
  CallApproval,
  SdkBridgeHandle,
  SdkBridgeOptions,
  SdkMcpManifest,
  SdkMessageForwarder,
} from "./acp-sdk-bridge.types.ts";
// The skill shapes live with the catalog; every other bridge file reads them through here.
export type { AgyCommand, DiscoveredSkills } from "./acp-skills.types.ts";
export type {
  SubagentStepEvent,
  SubagentWatcher,
  SubagentWatchPort,
  ToolCard,
} from "./acp-subagent.types.ts";
export type { AgentAnswer, AgyConnection, AgyNews } from "./agy-connection.types.ts";
export type {
  AcpSessionDeps,
  AcpSessionMapping,
  AcpSessionMapStore,
  AgyModelEntry,
  AgyRoster,
  ClaudeLaunchArgs,
  ParsedMcpServers,
  PlannerStep,
  RequestedMcpServers,
  SessionLook,
  SessionRecord,
  SessionRecordStore,
  SessionWork,
  ToolResultStep,
  ToolRules,
  TranscriptStore,
  TurnEnd,
  TurnUsage,
  UserSessionTitle,
  WakeupToolCall,
  WakeupTranscriptStep,
  WakeupWatcher,
  WakeupWatchPort,
};
