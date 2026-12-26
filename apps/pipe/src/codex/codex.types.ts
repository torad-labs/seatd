import type {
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
import type { CardCall } from "../acp/acp-card-decision.policy.ts";
import type { TurnDrawer } from "../acp/acp-turn.service.ts";
import type { CodexCompactionLog } from "./codex-compaction.types.ts";
import type { CodexAnswer, CodexRpc } from "./codex-connection.types.ts";
import type { CodexPlace } from "./codex-permission.policy.ts";
import type { CodexQueuedRequest } from "./codex-request-decisions.policy.ts";
import type { NamedTurnId, RunningTurn, StartedTurn, TurnOutcome } from "./codex-running-turn.policy.ts";

/*
 * Edge ports, session dependencies, and shared runtime state shapes for `seatd-pipe --codex`.
 */

interface CodexStartOptions {
  /** The folder the process runs in: where the session works now, since the one it began in may be gone. */
  readonly cwd: string;
  readonly launch: ClaudeLaunchArgs;
  readonly mcpServers: readonly AcpMcpServer[];
}

interface CodexSessionDeps {
  readonly hostSessionId?: string | undefined;
  /** The folder the session was started in, which names its transcript whatever folder it later works in. */
  readonly cwd: string;
  /** The person's home folder, which `~/` in a folder Desktop grants stands for. */
  readonly home?: string | undefined;
  readonly prefix: string;
  readonly launch: ClaudeLaunchArgs;
  readonly pid?: number | undefined;
  readonly shutdown?: AbortSignal;
  now(): number;
  uuid(): string;
  writeLine(line: JsonRecord): void;
  log(line: string): void;
  /** The real place of the folder at the absolute `path`; undefined when no folder is there. */
  realFolderOf(path: string): string | undefined;
  /** As `WorkFolders.moveSession` (`acp-session-deps.types.ts`). */
  moveSession(sessionId: string, folder: string): void;
  startCodex(
    options: CodexStartOptions,
  ): Promise<{ readonly connection: CodexConnection | undefined; readonly reason: string }>;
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

/**
 * What Codex said of turns the session has not named yet: completions by turn id, the turns it said `turn/started`
 * for, and error notices' reasons; and why it refused to stop a turn.
 */
interface TurnReports {
  readonly early: Map<string, TurnOutcome>;
  readonly started: Set<string>;
  readonly errors: Map<string, string>;
  readonly stopsRefused: Map<string, string>;
}

/**
 * The methods this session asks of `codex app-server`, from codex-cli 0.170.0's `ClientRequest`, and the one notice it
 * sends. A method is sent only by a name in this table: a name built at run time, or one Codex does not take, does not
 * compile. `turn/interrupt` is sent from one function alone (ast-grep rule codex-interrupts-a-started-turn).
 */
type CodexClientMethod =
  | "initialize"
  | "thread/start"
  | "thread/resume"
  | "thread/read"
  | "config/read"
  | "model/list"
  | "turn/start"
  | "turn/interrupt"
  | "thread/backgroundTerminals/terminate";
type CodexClientNotice = "initialized";

/**
 * What became of a background command Codex was asked to end: `ended`, every process of it seen gone; `refused`, Codex
 * says it runs no such command; `running`, some of it outlived being ended by force; `unseen`, Codex says it ended it
 * and nothing could be seen of its processes.
 */
type TerminalEnd = "ended" | "refused" | "running" | "unseen";

/** The JSON-RPC connection to `codex app-server`, which sends only what Codex takes (`CodexClientMethod`). */
interface CodexConnection extends Omit<CodexRpc, "request" | "post" | "notify"> {
  request(method: CodexClientMethod, params: JsonRecord): Promise<CodexAnswer>;
  post(method: CodexClientMethod, params: JsonRecord): number | undefined;
  notify(method: CodexClientNotice, params: JsonRecord): boolean;
  /** Ends one background command by `terminate`, Codex's own request, and sees its processes gone. */
  endTerminal?(terminate: () => Promise<boolean>): Promise<TerminalEnd>;
}

/** A command Codex started and has not said is over. */
interface CodexCommand {
  /** The thread that runs it: the session's, or a subagent's. */
  readonly threadId: string;
  /** Codex's own number for the terminal it runs in, which is no process id. */
  readonly terminal: string;
  readonly command: string;
  /** The name its task is known by, once its turn has ended without it. */
  task: string | undefined;
  /** How Codex said it ended while it was being stopped: its word counts if the stop turns out not to have ended it. */
  end?: { readonly status: "completed" | "failed"; readonly summary: string };
}

/** A subagent: a thread of its own in the same Codex, which goes on after the turn that started it. */
interface CodexAgent {
  /** What it was last given to do, or its name when Codex gives only that. */
  task: string | undefined;
  /** The turn it works in, once Codex has said it started; none while it does not work. */
  turn: StartedTurn | undefined;
}

/** The models Codex offers, and the one it runs when none is asked for. */
interface CodexRoster extends AgyRoster {
  readonly current: string | undefined;
}

interface LiveCodex {
  readonly connection: CodexConnection;
  readonly threadId: string;
  readonly sessionId: string;
  readonly transcript: TranscriptStore;
  readonly sessionRecord: SessionRecordStore;
  readonly drawer: TurnDrawer;
  readonly roster: CodexRoster;
  /** Where the thread works now: as it opened, or as the last turn moved it. */
  place: CodexPlace;
  /** The methods of notices this Codex sent that the session does not know, each already written to the log. */
  readonly unknownNoticesLogged: Set<string>;
  /** Commands Codex started and has not said are over, by the id of their step (`codex-background.service.ts`). */
  readonly commands: Map<string, CodexCommand>;
  /** The subagents Codex has spoken of, by their thread. */
  readonly agents: Map<string, CodexAgent>;
  /** Commands being stopped: what Codex says of one meanwhile is the stop's doing. */
  readonly stopping: Set<CodexCommand>;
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
 * `preparing` while Codex is started for it, `turn` from when its own turn starts until
 * that turn ends, `after-turn` while the ended turn is recorded, and `stopped` once the person stopped it while it was
 * prepared: it was answered cancelled then, and its own turn never starts. A Send now cannot stop a turn Codex has not
 * started yet, so a waiting message sent now owes a stop (`sentNowAhead`) until Codex says `turn/started` for the
 * message's own turn and the stop is sent; withdrawing the waiting message before that takes back what it owed.
 */
interface CodexInFlight {
  readonly uuid: string;
  stage: "preparing" | "stopped" | "turn" | "after-turn";
  readonly sentNowAhead: Set<string>;
}

interface StoppedUnrecorded {
  readonly uuid: string;
  readonly message: JsonRecord;
  readonly origin: JsonRecord | undefined;
}

/**
 * An approval Codex asked for, put to Desktop as one card: Codex's request, the Codex that asked, and the exact call the
 * card showed, which is all an allow can approve.
 */
interface PendingCodexApproval extends CardCall {
  readonly rpcId: JsonValue;
  readonly connection: CodexConnection;
}

/** A connector change the person is told of once Codex has restarted with it (`codex-restart.service.ts`). */
interface RestartWaiter {
  readonly requestId: string;
  readonly answer: JsonRecord;
}

/** The open question whether to end what Codex runs to restart it now, and the running work it named. */
interface RestartQuestion {
  readonly requestId: string;
  readonly named: ReadonlySet<string>;
}

/** The person's answer, and what they answered about: "restart" ends only the work named, "wait" holds one change. */
interface RestartChoice {
  readonly answer: "restart" | "wait";
  readonly named: ReadonlySet<string>;
  readonly change: string;
}

interface CodexState {
  readonly deps: CodexSessionDeps;
  readonly pendingApprovals: Map<string, PendingCodexApproval>;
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
  /** The MCP servers Desktop last gave the session, those switched off included. */
  mcpServers: ParsedMcpServers;
  /** The names of the servers the person switched off, which Codex is not given. */
  readonly mcpOff: Set<string>;
  /** What the last Codex opened was given of each server, by name (`codex-mcp-servers.policy.ts`). */
  openedMcp: Map<string, string>;
  /** Changes to be answered once Codex has restarted with them. */
  readonly restartWaiters: RestartWaiter[];
  /** Codex is being restarted with no message in hand; a message that comes waits until that is over. */
  isRestarting: boolean;
  restartQuestion: RestartQuestion | undefined;
  restartChoice: RestartChoice | undefined;
  /** The folder Codex works in, which Desktop can move. */
  cwd: string;
  /** The folders the session was started with or Desktop added, and those of its last `permissions` write. */
  addedFolders: readonly string[];
  permissionFolders: readonly string[];
  resumeSessionId: string | undefined;
  resumeThreadId: string | undefined;
  hasEmittedSystemInit: boolean;
  hasAnsweredInitialize: boolean;
  currentModel: string;
  effort: string | undefined;
  permissionMode: string;
  /** Context carried in the next accepted turn, never run by itself. */
  pendingHandoff: string | undefined;
  /** What Desktop's `initialize` said to tell the model, which each Codex opened is told. */
  desktopGuidance: string | undefined;
  /**
   * The messages the person stopped before Codex was given them, which the next message's turn carries first, each
   * marked stopped (`codex-owed.policy.ts`). Read from the transcript whenever a Codex opens, and added to as the
   * person stops one, so it always mirrors the stopped messages at the transcript's end.
   */
  stoppedAhead: JsonRecord[];
  /** Messages the person stopped with no Codex open to record them through; recorded once one is. */
  readonly stoppedUnrecorded: StoppedUnrecorded[];
  /**
   * Desktop's messages taken into the queue before the session had an id of its own to say (`--continue`, whose id
   * is the thread's): told `queued` once `system/init` names that id (`codex-command-lifecycle.service.ts`).
   */
  readonly queuedUntold: { readonly line: JsonRecord; readonly uuid: string }[];
  gatewayModelsNote: string | undefined;
  activeTurnId: NamedTurnId | undefined;
  /** The running turn once Codex has said `turn/started` for it; until then no stop can be sent to it. */
  activeTurnStarted: StartedTurn | undefined;
  /** The person's Stop (or a signal) asked to stop the running turn, and it is sent once Codex has started it. */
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
  /** Runs what waits, once nothing runs: for a change outside the queue that something waited for. */
  wake(): void;
}

/**
 * What a handler of one of Codex's lines is given of the session: all of it but the session's current Codex. A line
 * reaches only the Codex it came from (`LiveLine`, `codex-incoming.service.ts`), and a handler has no way to the
 * current one, so it cannot act on a Codex the line did not come from.
 */
type CodexLineState = Omit<CodexState, "live">;

export type {
  CodexAgent,
  CodexAsked,
  CodexClientMethod,
  CodexCommand,
  CodexConnection,
  CodexLineState,
  CodexRoster,
  CodexSessionDeps,
  CodexStartOptions,
  CodexState,
  LiveCodex,
  PendingCodexApproval,
  PendingMcp,
  QueuedCodexAction,
  RestartChoice,
  RestartQuestion,
  StoppedUnrecorded,
  TerminalEnd,
};
