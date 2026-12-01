import type { CheckpointStep } from "./acp-compaction.types.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type { AppliedMcpServer } from "./acp-mcp-status.types.ts";
import type { AcpMcpServer, RemoteMcpServer } from "./acp-mcp-transport.types.ts";
import type { AcpSessionEdges } from "./acp-session-deps.types.ts";
import type { AgyCommand, DiscoveredSkills } from "./acp-skills.types.ts";
import type { TrackedTaskMeta } from "./acp-task.types.ts";

/*
 * Shapes for `seatd-pipe --acp` (Claude Desktop stream-json <-> ACP bridge): protocol records, parsed CLI flags,
 * normalized MCP server entries, tool cards, and the edge ports that isolate I/O so the session logic is pure.
 */

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonRecord;
interface JsonRecord {
  readonly [key: string]: JsonValue | undefined;
}

interface AgyModelEntry {
  readonly id: string;
  readonly label: string;
  readonly efforts: readonly string[];
  readonly defaultEffort: string | undefined;
}

interface AgyRoster {
  readonly models: readonly AgyModelEntry[];
  readonly contextWindow: number;
  readonly current: string | undefined;
}

interface ClaudeLaunchArgs {
  readonly model: string | undefined;
  readonly resume: string | undefined;
  readonly sessionId: string | undefined;
  readonly permissionMode: string;
  readonly effort: string | undefined;
  readonly addDirs: readonly string[];
  readonly version: string;
  readonly mcpConfigs?: readonly string[] | undefined;
}

interface ToolCard {
  readonly name: string;
  readonly input: JsonRecord;
  readonly title: string;
  readonly trackedTask: TrackedTaskMeta | undefined;
}

interface SdkMcpManifest {
  readonly initializeResult: JsonRecord | undefined;
  readonly toolsListResult: JsonRecord | undefined;
}

interface ParsedMcpServers {
  readonly external: readonly AcpMcpServer[];
  readonly sdkNames: readonly string[];
  readonly allNames: readonly string[];
  readonly manifests: ReadonlyMap<string, SdkMcpManifest>;
}

interface SessionLook {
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
  readonly stopReason: string | undefined;
  readonly error: string | undefined;
  readonly durationMs: number;
  readonly usage: TurnUsage;
  readonly model: string;
  readonly window: number;
}

type AcpAnswer =
  | { readonly kind: "result"; readonly result: JsonRecord }
  | { readonly kind: "refused"; readonly code: number; readonly message: string }
  | { readonly kind: "ended" };

interface AcpConnection {
  request(method: string, params: JsonRecord): Promise<AcpAnswer>;
  post(method: string, params: JsonRecord): number | undefined;
  notify(method: string, params: JsonRecord): boolean;
  respond(id: JsonValue, result: JsonRecord): boolean;
  refuse(id: JsonValue, options: { readonly code: number; readonly message: string }): boolean;
  incoming(): AsyncIterable<JsonRecord>;
  lastWords(): string;
  close(): void;
}

interface SdkBridgeHandle {
  readonly urlPrefix: string;
  readonly token: string;
  resetSessions?(): void;
  retainExternalHttp?(targets: ReadonlySet<RemoteMcpServer>): void;
  /** The tools served to agy by this particular loopback route, not the shared on-disk catalog. */
  listedExternalToolsOf?(target: RemoteMcpServer): JsonRecord | undefined;
  close(): void;
}

type SdkMessageForwarder = (serverName: string, message: JsonRecord) => Promise<JsonRecord | undefined>;

interface SdkBridgeOptions {
  readonly hostSessionId?: string | undefined;
  approveCall?(serverName: string, message: JsonRecord, options: { signal: AbortSignal }): Promise<boolean>;
  forward(serverName: string, message: JsonRecord): Promise<JsonRecord | undefined>;
  externalHttpOf?(serverName: string, routeId: string): RemoteMcpServer | undefined;
  manifestOf?(serverName: string): SdkMcpManifest | undefined;
  extraInstructionsOf?(serverName: string): string | undefined;
  readonly share?: McpShare | undefined;
  /** `agy` listed a relayed server's tools on the loopback, given `toolsListResult`: it is connecting that server. */
  onToolsListed?(serverName: string, toolsListResult: JsonRecord): void;
  readonly log?: ((line: string) => void) | undefined;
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
}

interface AcpSessionMapStore {
  read(sessionId: string): Promise<AcpSessionMapping | undefined>;
  write(sessionId: string, mapping: AcpSessionMapping): Promise<void>;
}

interface SubagentStepEvent {
  readonly summary: string;
  readonly toolCards: readonly ToolCard[];
}

interface SubagentWatcher {
  bindConversationId(conversationId: string): void;
  stop(): void;
}

interface SubagentWatchPort {
  watch(options: {
    readonly taskId: string;
    readonly prompt: string;
    readonly parentSessionId: string;
    /** The session's MCP servers now, which tell a direct `mcp_<server>_<tool>` call's server from its tool. */
    mcpServerNames(): readonly string[];
    isConversationClaimed?(conversationId: string): boolean;
    onConversationId?(conversationId: string): void;
    onDiscoveryTimeout?(): void;
    onStep(event: SubagentStepEvent): void;
  }): SubagentWatcher;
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
      readonly toolCalls: readonly WakeupToolCall[];
      readonly usage: TurnUsage | undefined;
    }
  | {
      readonly kind: "tool_result";
      readonly stepIndex?: number | undefined;
      readonly status: "DONE" | "RUNNING" | "ERROR" | "CANCELLED";
      readonly content: string;
      readonly isTruncated?: boolean | undefined;
      readonly backgroundTaskId: string | undefined;
      readonly backgroundDescription: string | undefined;
    }
  | {
      readonly kind: "user_input";
      readonly stepIndex?: number | undefined;
      /** What `agy` wrote that it read, wrappers and all; absent where the step did not carry it. */
      readonly content?: string | undefined;
      /** True when `agy` cut `content` short, which it does to a long message: part of the text, not the text. */
      readonly isTruncated?: boolean | undefined;
    }
  | CheckpointStep;

interface WakeupWatcher {
  pause(): void;
  resumeFromEnd(): Promise<void>;
  pollNow?(): Promise<void>;
  stop(): void;
}

interface WakeupWatchPort {
  watch(options: { readonly agySessionId: string; onStep(step: WakeupTranscriptStep): void }): WakeupWatcher;
}

interface AcpSessionDeps extends AcpSessionEdges {
  readonly hostSessionId?: string | undefined;
  readonly cwd: string;
  readonly prefix: string;
  readonly launch: ClaudeLaunchArgs;
  readonly pid?: number | undefined;
  now(): number;
  uuid(): string;
  writeLine(line: JsonRecord): void;
  log(line: string): void;
  startAgy(
    launch: ClaudeLaunchArgs,
    options?: { readonly hookEnv: Readonly<Record<string, string>> },
  ): Promise<{ readonly connection: AcpConnection | undefined; readonly reason: string }>;
  startSdkBridge(options: SdkBridgeOptions): Promise<SdkBridgeHandle>;
  openTranscript(sessionId: string): TranscriptStore;
  openSessionRecord(sessionId: string): SessionRecordStore;
  readonly sessionMap?: AcpSessionMapStore;
  readAgyUsage?(agySessionId: string): Promise<TurnUsage | undefined>;
  listGatewayModels?(): Promise<readonly string[]>;
  discoverSkills?(): Promise<DiscoveredSkills>;
  readonly subagentWatch?: SubagentWatchPort | undefined;
  readonly wakeupWatch?: WakeupWatchPort | undefined;
  readonly unsolicitedIdleMs?: number | undefined;
  /** A second `session/prompt` steers a running one (`agy`); `yieldedIdleMs` is the quiet that means waiting. */
  readonly canSteerTurns?: boolean | undefined;
  readonly yieldedIdleMs?: number | undefined;
}

export type { AcpMcpServer, NameValuePair, RemoteMcpServer } from "./acp-mcp-transport.types.ts";
// The skill shapes live with the catalog; every other bridge file reads them through here.
export type { AgyCommand, DiscoveredSkills } from "./acp-skills.types.ts";
export type {
  AcpAnswer,
  AcpConnection,
  AcpSessionDeps,
  AcpSessionMapping,
  AcpSessionMapStore,
  AgyModelEntry,
  AgyRoster,
  ClaudeLaunchArgs,
  JsonPrimitive,
  JsonRecord,
  JsonValue,
  ParsedMcpServers,
  SdkBridgeHandle,
  SdkBridgeOptions,
  SdkMcpManifest,
  SdkMessageForwarder,
  SessionLook,
  SessionRecordStore,
  SubagentStepEvent,
  SubagentWatcher,
  SubagentWatchPort,
  ToolCard,
  TranscriptStore,
  TurnEnd,
  TurnUsage,
  UserSessionTitle,
  WakeupToolCall,
  WakeupTranscriptStep,
  WakeupWatcher,
  WakeupWatchPort,
};
