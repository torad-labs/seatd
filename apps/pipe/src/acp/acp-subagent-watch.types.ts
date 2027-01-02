import type { TranscriptWatch } from "../adapters/agy-state/agy-state.adapter.ts";
import type { SubagentStepEvent } from "./acp.types.ts";
import type { DiscoveryState } from "./acp-subagent-discovery.adapter.ts";

/* One subagent watcher's state (`acp-subagent-watch.adapter.ts`). */

interface WatchState extends DiscoveryState {
  readonly discoveryTimeoutMs: number;
  readonly canSeeWrites: boolean;
  /** The followed conversation's transcript watch, while one holds. */
  transcriptWatch: TranscriptWatch | undefined;
  /** A watch could not be made and that was said, so it is not said again on every tick. */
  hasWarnedOfWatch: boolean;
  readonly canHoldUnseenSiblings: boolean;
  readonly onConversationId: ((conversationId: string) => void) | undefined;
  readonly onDiscoveryTimeout: (() => void) | undefined;
  mcpServerNames(): readonly string[];
  stopTimer(): void;
  startTimer(): void;
  /** Slows the clock to the backstop, while a watch tells of the transcript's writes. */
  backstopTimer(): void;
  onStep(event: SubagentStepEvent): void;
  /** The search gave up: nothing is looked for any more, but a name given later is still followed. */
  isDiscoveryOver: boolean;
  byteOffset: number;
  isAuthoritative: boolean;
  isStopped: boolean;
  isPolling: boolean;
  hasPendingPoll: boolean;
  generation: number;
}

export type { WatchState };
