import type {
  AcpConnection,
  AcpMcpServer,
  AcpSessionMapStore,
  AgyRoster,
  ClaudeLaunchArgs,
  JsonRecord,
  JsonValue,
  ParsedMcpServers,
  SdkBridgeHandle,
  SdkBridgeOptions,
  SdkMcpManifest,
  SessionRecordStore,
  TranscriptStore,
  TurnUsage,
  UserSessionTitle,
} from "../acp/acp.types.ts";
import type { AppliedMcpServer } from "../acp/acp-mcp-status.types.ts";
import type { TurnDrawer } from "../acp/acp-turn.service.ts";
import type { CodexCompactionLog } from "./codex-compaction.types.ts";
import type { CodexSandboxMode } from "./codex-permission.policy.ts";
import type { CodexQueuedRequest } from "./codex-request-decisions.policy.ts";
import type { NamedTurnId, RunningTurn, TurnOutcome } from "./codex-running-turn.policy.ts";

/*
 * Edge ports, session dependencies, and shared runtime state shapes for `seatd-pipe --codex`.
 */

interface CodexStartOptions {
  readonly launch: ClaudeLaunchArgs;
  readonly mcpServers: readonly AcpMcpServer[];
}

interface CodexSessionDeps {
  readonly hostSessionId?: string | undefined;
  readonly cwd: string;
  readonly prefix: string;
  readonly launch: ClaudeLaunchArgs;
  readonly pid?: number | undefined;
  readonly shutdown?: AbortSignal;
  now(): number;
  uuid(): string;
  writeLine(line: JsonRecord): void;
  log(line: string): void;
  startCodex(
    options: CodexStartOptions,
  ): Promise<{ readonly connection: AcpConnection | undefined; readonly reason: string }>;
  startSdkBridge(options: SdkBridgeOptions): Promise<SdkBridgeHandle>;
  openTranscript(sessionId: string): TranscriptStore;
  openSessionRecord(sessionId: string): SessionRecordStore;
  readonly sessionMap?: AcpSessionMapStore;
  listGatewayModels?(): Promise<readonly string[]>;
  /** The end of a Codex rollout file, where a compaction Codex just wrote is; undefined when it cannot be read. */
  readRolloutTail?(path: string): Promise<string | undefined>;
  /** Where a session's Claude transcript is, named after a compaction as where the earlier turns can be read. */
  transcriptPathOf?(sessionId: string): string | undefined;
  /** Bounds how long a Desktop SDK MCP call may wait before failing with a timeout error. */
  readonly mcpTimeoutMs?: number | undefined;
}

interface PendingMcp {
  readonly rpcId: JsonValue | undefined;
  readonly deferred: PromiseWithResolvers<JsonRecord | undefined>;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

/** What Codex said of turns the session has not named yet: completions by turn id, and error notices' reasons. */
interface TurnReports {
  readonly early: Map<string, TurnOutcome>;
  readonly errors: Map<string, string>;
}

interface LiveCodex {
  readonly connection: AcpConnection;
  readonly threadId: string;
  readonly sessionId: string;
  readonly transcript: TranscriptStore;
  readonly sessionRecord: SessionRecordStore;
  readonly drawer: TurnDrawer;
  readonly roster: AgyRoster;
  /** The sandbox the thread's commands run in now: the one it opened with, or the last a turn moved it to. */
  sandbox: CodexSandboxMode;
  /** The methods of notices this Codex sent that the session does not know, each already written to the log. */
  readonly unknownNoticesLogged: Set<string>;
}

/** A Desktop control request as it was read: its id and its body. */
interface CodexAsked {
  readonly requestId: string;
  readonly request: JsonRecord;
}

/**
 * What waits in Codex's queue, in Desktop's order. A control request is queued only by a name the decision table
 * serves from the queue (`codex-request-decisions.policy.ts`), so no request reaches the queue undecided.
 */
type QueuedCodexAction =
  | ({ readonly kind: "control"; readonly name: CodexQueuedRequest } & CodexAsked)
  | { readonly kind: "user"; readonly line: JsonRecord; readonly uuid: string; readonly isQueued: boolean };

/**
 * The person's message the queue is giving to Codex, from when it is taken off the queue until it is done with:
 * `preparing` while Codex is started for it and its silent handoff runs, `turn` from when its own turn starts until
 * that turn ends, `after-turn` while the ended turn is recorded, and `stopped` once the person stopped it while it was
 * prepared: it was answered cancelled then, and its own turn never starts. A Send now cannot stop a turn Codex has not
 * named yet, so a waiting message sent now owes a stop (`sentNowAhead`) until Codex names the message's own turn and
 * the stop is sent; withdrawing the waiting message before that takes back what it owed.
 */
interface CodexInFlight {
  readonly uuid: string;
  stage: "preparing" | "stopped" | "turn" | "after-turn";
  readonly sentNowAhead: Set<string>;
}

interface CodexState {
  readonly deps: CodexSessionDeps;
  readonly pendingApprovals: Map<string, JsonValue>;
  readonly pendingMcp: Map<string, PendingMcp>;
  readonly sdkManifests: Map<string, SdkMcpManifest>;
  readonly queued: QueuedCodexAction[];
  inFlight?: CodexInFlight | undefined;
  drainRequests?: string[];
  identifyNext?: string | undefined;
  /** `<config>/sessions/<pid>.json`, written from startup until EOF whether or not codex is live. */
  readonly sessionRecord: SessionRecordStore;
  /** The Desktop session id the record carries until a thread opens (`--resume`, `--session-id` or a fresh id). */
  readonly earlySessionId: string;
  pendingSessionTitle?: UserSessionTitle | undefined;
  live: LiveCodex | undefined;
  unusableReason: string | undefined;
  bridge: SdkBridgeHandle | undefined;
  appliedMcp: readonly AppliedMcpServer[];
  lastParsedMcp: ParsedMcpServers;
  resumeSessionId: string | undefined;
  resumeThreadId: string | undefined;
  hasEmittedSystemInit: boolean;
  hasAnsweredInitialize: boolean;
  currentModel: string;
  effort: string | undefined;
  permissionMode: string;
  pendingHandoff: string | undefined;
  pendingGuidance: string | undefined;
  /**
   * Each message the person stopped before Codex was given it, in order. Desktop shows them as sent and stopped, so
   * Codex is given them, each marked as Claude Code marks a stopped message, at the start of the next message's turn.
   */
  readonly stoppedUnsent: JsonRecord[];
  gatewayModelsNote: string | undefined;
  activeTurnId: NamedTurnId | undefined;
  isInterruptAsked: boolean;
  activeTurnDone: RunningTurn | undefined;
  turnReports?: TurnReports | undefined;
  lastUsage: TurnUsage;
  /** What the thread held before Codex last reported it shrank, until that compaction is written. */
  preCompactionTokens: number | undefined;
  compactions: CodexCompactionLog;
  contextWindow: number;
  isTurnRunning: boolean;
  isDesktopInputClosed: boolean;
  isClosed: boolean;
}

/**
 * What a handler of one of Codex's lines is given of the session: all of it but the session's current Codex. A line
 * reaches only the Codex it came from (`LiveLine`, `codex-incoming.service.ts`), and a handler has no way to the
 * current one, so it cannot act on a Codex the line did not come from.
 */
type CodexLineState = Omit<CodexState, "live">;

export type {
  CodexAsked,
  CodexLineState,
  CodexSessionDeps,
  CodexStartOptions,
  CodexState,
  LiveCodex,
  PendingMcp,
  QueuedCodexAction,
};
