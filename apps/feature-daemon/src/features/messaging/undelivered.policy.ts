import type { EpisodeId } from "#kernel/episode-id.ts";
import type { DeliveryStateKind, StoredDelivery } from "./delivery.types.ts";
import type { StoredTurnMessage, TurnInboxStage } from "./turn-inbox.types.ts";

/**
 * Outbox states whose message has not been seen to reach the seat: still queued, being typed, or typed and not yet
 * found in the seat's transcript. A typed message may still sit in the program's input, unread.
 */
const QUEUED_STATES: ReadonlySet<DeliveryStateKind> = new Set<DeliveryStateKind>(["queued", "actuating"]);
const UNCONFIRMED_STATE: DeliveryStateKind = "actuated";

/**
 * Turn-inbox stages whose message the program has not taken. `entered` is the program's own turn, which is the
 * seat's work in hand, and `final` is over.
 */
const UNTAKEN_STAGES: ReadonlySet<TurnInboxStage> = new Set<TurnInboxStage>([
  "waiting",
  "entering",
  "afterEnter",
  "returned",
]);

/** The run the rows are counted against: its episode, and its start in wall ms when it is known. */
interface CountedRun {
  readonly episode: EpisodeId;
  readonly startedAt?: number | undefined;
}

/**
 * A row for this run: one pinned to it, or one pinned to no run, which the seat's live run takes, unless it was
 * typed before this run started, into a run before it.
 */
function isForRun(row: StoredDelivery, run: CountedRun): boolean {
  if (row.recipientEpisode !== undefined) {
    return row.recipientEpisode === run.episode;
  }
  return run.startedAt === undefined || row.actuatedAt === undefined || row.actuatedAt >= run.startedAt;
}

/**
 * What was sent to a seat's run and has not reached it, counted from the outbox's and turn inbox's rows. A typed
 * message `isWorkInHand` names is the work the seat is finishing, and is not counted; one still queued always is.
 */
export function undeliveredOf(input: {
  readonly deliveries: readonly StoredDelivery[];
  readonly turns: readonly StoredTurnMessage[];
  readonly episode: EpisodeId;
  /** When the run started, in wall ms: a row typed before it went to an earlier run. */
  readonly runStartedAt?: number | undefined;
  isWorkInHand?(messageId: string): boolean;
}): { readonly queued: number; readonly unconfirmed: number; readonly turns: number } {
  const run = { episode: input.episode, startedAt: input.runStartedAt };
  const forRun = input.deliveries.filter((row) => isForRun(row, run));
  const isInHand = input.isWorkInHand ?? ((): boolean => false);
  return {
    queued: forRun.filter((row) => QUEUED_STATES.has(row.state)).length,
    unconfirmed: forRun.filter((row) => row.state === UNCONFIRMED_STATE && !isInHand(row.messageId)).length,
    turns: input.turns.filter((message) => UNTAKEN_STAGES.has(message.stage)).length,
  };
}
