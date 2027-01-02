import type { CheckpointStep } from "./acp-compaction.types.ts";

import type { JsonRecord } from "./acp-json.types.ts";
import type { AppliedMcpServer } from "./acp-mcp-status.types.ts";
import type { AcpMcpServer } from "./acp-mcp-transport.types.ts";
import type { SdkMcpManifest } from "./acp-sdk-bridge.types.ts";

import type { AgyCommand } from "./acp-skills.types.ts";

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
  /** The ids of Desktop's model picker, which its own tools take; none when it gave no list. */
  readonly modelIds?: readonly string[] | undefined;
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

export type { McpRegistration } from "./acp-delivery.types.ts";
export type { JsonRecord, JsonValue } from "./acp-json.types.ts";
export type { AcpMcpServer, NameValuePair, RemoteMcpServer } from "./acp-mcp-transport.types.ts";
export type {
  SdkBridgeHandle,
  SdkBridgeOptions,
  SdkMcpManifest,
} from "./acp-sdk-bridge.types.ts";
// The skill shapes live with the catalog; every other bridge file reads them through here.
export type { AgyCommand } from "./acp-skills.types.ts";
export type {
  SubagentStepEvent,
  SubagentWatcher,
  SubagentWatchPort,
  ToolCard,
} from "./acp-subagent.types.ts";
export type {
  AcpSessionMapping,
  AcpSessionMapStore,
  AgyModelEntry,
  AgyRoster,
  ClaudeLaunchArgs,
  ParsedMcpServers,
  RequestedMcpServers,
  SessionLook,
  SessionRecordStore,
  ToolRules,
  TranscriptStore,
  TurnEnd,
  TurnUsage,
  UserSessionTitle,
  WakeupToolCall,
  WakeupTranscriptStep,
};
