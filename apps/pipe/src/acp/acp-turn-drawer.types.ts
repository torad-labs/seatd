import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import type { JsonRecord, SubagentWatcher, SubagentWatchPort, TranscriptStore } from "./acp.types.ts";
import type { FrameContext } from "./acp-frames.policy.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";
import type { AppResults } from "./acp-mcp-app-results.service.ts";
import type { CommandStopTarget } from "./acp-session-deps.types.ts";
import type { ActiveTaskSummary, TrackedTaskMeta } from "./acp-task.types.ts";
import type { LaunchBindings, LifecycleLedger, TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import type { TranscriptOwner } from "./acp-transcript.policy.ts";

/*
 * The turn drawer's shapes (`acp-turn.service.ts`): its edges, the state its services share, and a queue operation it
 * writes to the Claude transcript, as Claude Code records a queued message being taken, dropped or run.
 */

interface OpenBlock {
  readonly kind: "text" | "thinking";
  readonly index: number;
  text: string;
}

interface TurnDrawerDeps {
  readonly owner: TranscriptOwner;
  readonly transcript: TranscriptStore;
  readonly parentSessionId: string;
  readonly subagentWatch?: SubagentWatchPort | undefined;
  /** The conversation is one this process resumes: its earlier subagents are unknown (`SubagentWatchPort`). */
  readonly isResumedConversation?: boolean | undefined;
  now(): number;
  uuid(): string;
  /** The driver can reuse a call id after reconnect. Desktop acts on the row minted for this invocation instead. */
  newTaskRowId?(): string;
  /** The model the `agy` this drawer draws was started with: what a line names until a turn or a change says another. */
  readonly model?: string | undefined;
  /** Which `agy` connection the drawer draws (`AgyConnection.generation`), for its log lines. */
  readonly generation?: string | undefined;
  /** The rows Desktop is still shown for commands of earlier connections, listed with this connection's own. */
  carriedRows?(): readonly ActiveTaskSummary[];
  /**
   * The ids Desktop still holds a row under for commands of earlier connections. A call of this connection is never
   * told under one (`openCall`), so a Stop of such a command is never read as a call made since.
   */
  carriedCalls?(): readonly string[];
  /** What the connection's own launch witness recorded of each command `agy` launched; none when it has no witness. */
  readonly launchBindings?: LaunchBindings | undefined;
  /**
   * Watches a launch of this connection by its name and signals nothing: `true` once its whole process group is seen
   * gone, `false` when the connection closes first; nothing when the launch cannot be verified, or is not witnessed.
   */
  watchLaunch?(target: CommandStopTarget): Promise<boolean> | undefined;
  /** How long (ms) a command seen gone is left for `agy` to report its own outcome before its row ends. */
  readonly stopSettleMs?: number | undefined;
  /** The clock the drawer's waits run on (`AcpSessionDeps.turnTimer`). */
  readonly turnTimer?: PipeTimer | undefined;
  writeLine(line: JsonRecord): void;
  readonly log?: ((line: string) => void) | undefined;
  readonly witnessMcp?: ((server: string) => (() => void) | undefined) | undefined;
  /** What was drawn, as the session's interaction trace is told it. */
  readonly onTurnOutput?: ((output: TurnOutput) => void) | undefined;
}

/** A Desktop stop of a subagent `agy` has not named the conversation of yet (`acp-subagent-stop.service.ts`). */
interface SubagentStopWaiter {
  /** The conversation is known: stop it. */
  stop(conversationId: string): void;
  /** Nothing looks for the conversation any more. The stop is kept, for when `agy` names it. */
  tell(): void;
  /** The task ended, or its connection closed, before the conversation was known. */
  abandon(): void;
}

interface DrawerState {
  readonly apps: AppResults;
  readonly deps: TurnDrawerDeps;
  readonly frameContext: FrameContext;
  readonly trackedTasks: Map<string, TrackedTaskMeta & { readonly rowId: string }>;
  /** One record for each invocation of this connection, tying a call, its task and their rows (`acp-task-lifecycle.service.ts`). */
  readonly lifecycle: LifecycleLedger;
  readonly subagentWatchers: Map<string, SubagentWatcher>;
  /** A null owner is a completed child the driver confirmed, whose transcript is not available for discovery. */
  readonly subagentTaskByConversationId: Map<string, string | null>;
  readonly authoritativeSubagentTasks: Set<string>;
  /** Subagents whose conversation search gave up: running, as far as anything shows, and not named yet. */
  readonly unfoundSubagents: Set<string>;
  /** Stops Desktop asked of subagents whose conversation is not known yet (`acp-subagent-stop.service.ts`). */
  readonly pendingSubagentStops: Map<string, readonly SubagentStopWaiter[]>;
  /** Pending `manage_subagents` `kill`/`kill_all` calls whose targets close as stopped once the call completes. */
  readonly pendingSubagentKills: Map<string, readonly string[] | "all">;
  readonly settledToolUses: Set<string>;
  readonly completedTools: Set<string>;
  readonly seenTools: Set<string>;
  /** Tool calls of the running turn whose result is not in the transcript yet. */
  readonly unansweredToolUses: Set<string>;
  /** Tool calls `agy` compacted away while they ran: their results are shown and stay out of the transcript. */
  readonly compactedToolUses: Set<string>;
  /** Calls a turn answered as it ended while `agy` still ran them: what `agy` says of them later is their real end. */
  readonly answeredAtTurnEnd: Set<string>;
  messageOpenedAt: number;
  /** The session's MCP servers, which tell a direct `mcp_<server>_<tool>` call's server from its tool. */
  mcpServerNames: readonly string[];
  onSubagentDiscoveryTimeout(taskId: string): void;
  /** A call's row was shown under a name of its own beside another call's (`acp-task-shared.service.ts`). */
  onOwnedBeside?(name: string, record: TaskLifecycle): void;
  parentUuid: string | null;
  transcriptChain: Promise<void>;
  isSilent: boolean;
  isTurnActive: boolean;
  /** Desktop was told `agy` is compacting and not yet that it stopped. */
  isCompactingShown: boolean;
  currentModel: string;
  /** What waits for the turn drawn now to be told its end: a change made meanwhile is told Desktop after it. */
  readonly afterTurn: (() => void)[];
  messageId: string | undefined;
  /** The id the open message's lines have in the transcript: `messageId`, or its own after a compaction seen late. */
  writtenMessageId: string | undefined;
  blockIndex: number;
  openBlock: OpenBlock | undefined;
  messageBlocks: JsonRecord[];
  lastThinkingBeatAt: number;
}

interface QueueOperationRecord {
  readonly operation: "enqueue" | "dequeue" | "remove";
  readonly commandUuid: string | undefined;
  readonly content: string | undefined;
  readonly reason: string | undefined;
  readonly origin?: JsonRecord | undefined;
}

export type { DrawerState, QueueOperationRecord, SubagentStopWaiter, TurnDrawerDeps };
