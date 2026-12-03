import type { JsonRecord, SubagentWatcher, SubagentWatchPort, TranscriptStore } from "./acp.types.ts";
import type { FrameContext } from "./acp-frames.policy.ts";
import type { TrackedTaskMeta } from "./acp-task.types.ts";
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
  now(): number;
  uuid(): string;
  writeLine(line: JsonRecord): void;
  readonly log?: ((line: string) => void) | undefined;
}

interface DrawerState {
  readonly deps: TurnDrawerDeps;
  readonly frameContext: FrameContext;
  readonly trackedTasks: Map<string, TrackedTaskMeta>;
  readonly subagentWatchers: Map<string, SubagentWatcher>;
  readonly subagentTaskByConversationId: Map<string, string>;
  readonly authoritativeSubagentTasks: Set<string>;
  /** Subagents Desktop stopped before their conversation was known: each is stopped as soon as it is. */
  readonly pendingSubagentStops: Map<string, (conversationId: string) => void>;
  readonly settledToolUses: Set<string>;
  readonly completedTools: Set<string>;
  readonly seenTools: Set<string>;
  /** Tool calls of the running turn whose result is not in the transcript yet. */
  readonly unansweredToolUses: Set<string>;
  /** Tool calls `agy` compacted away while they ran: their results are shown and stay out of the transcript. */
  readonly compactedToolUses: Set<string>;
  /** Calls a turn answered as it ended while `agy` still ran them: what `agy` says of them later is their real end. */
  readonly answeredAtTurnEnd: Set<string>;
  /** Override texts for tool calls whose ACP completion carries no text (such as `ask_question` elicitations). */
  readonly toolResultOverrides: Map<string, string>;
  messageOpenedAt: number;
  /** The session's MCP servers, which tell a direct `mcp_<server>_<tool>` call's server from its tool. */
  mcpServerNames: readonly string[];
  onSubagentDiscoveryTimeout(taskId: string): void;
  parentUuid: string | null;
  transcriptChain: Promise<void>;
  isSilent: boolean;
  isTurnActive: boolean;
  /** Desktop was told `agy` is compacting and not yet that it stopped. */
  isCompactingShown: boolean;
  currentModel: string;
  messageId: string | undefined;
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

export type { DrawerState, QueueOperationRecord, TurnDrawerDeps };
