import type { AcpAnswer } from "./acp.types.ts";
import { requeueInSendOrder } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { isAwaitingRead } from "./acp-prompt-reads.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { recordUnshownGone } from "./acp-stop-unsent.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * The bound on giving a message `agy` let go of unread again (`givenBack`): no third give to one `agy` with no read of
 * its own seen since the first. A give `agy` turned away at its door (`turnedAwayGive`) is none: it said it never took
 * the prompt, so it never held the message, and cannot have run it. Any other refusal may have held it, and counts. A
 * give is counted against the `agy` that held the message; at the end of the turn that lets it go again, the bound
 * asks whether the `agy` live then (`recipientOf`), the one it is given to next unless that one is lost first, is that
 * one. An `agy` started in place of one that exited holding it has not been given it, and is, as the opening message of
 * a turn `agy` was lost in is: whether it exited before the turn's end or after, before the message reached it, the
 * record names the one that exited, so the one in its place is given it at most twice. A message it lets go of unread
 * again is answered in place of a third give (`answerSpent`).
 */

/** The turn at whose end a message may be given again: the `agy` it ran on and how it ended. */
interface GiveBackTurn {
  readonly live: LiveSession;
  readonly answer: AcpAnswer;
}

/**
 * The `agy` that held the turn's prompts, which a message given back is counted against: the read table's owner
 * (`startReadsOf`). An `agy` started in place of a lost one before the turn's end has been given nothing yet, so it is
 * not the live connection that let go of them.
 */
function holderOf(state: AcpSessionState, live: LiveSession): LiveSession["connection"] {
  return state.steer.readsOf?.connection ?? live.connection;
}

/**
 * The `agy` a message given again at the end of the turn `live` ran would go to: the live one. When the turn ended with
 * `live`'s `agy` gone, that is one started in its place, or none yet, never the one gone, though `live` still names it
 * until it is let go of (`detachDeadAcpSession`); a Stop's turn that ended so is answered as cancelled once it is.
 */
function recipientOf(state: AcpSessionState, turn: GiveBackTurn): LiveSession["connection"] | undefined {
  const current = state.live?.connection;
  if (
    current === state.pendingDeadConnection ||
    (turn.answer.kind === "ended" && current === turn.live.connection)
  ) {
    return undefined;
  }
  return current;
}

/**
 * Whether message `entry` was given back already to the `agy` it would go to now (`recipientOf`), with no read of that
 * `agy`'s own seen since, and the give that just ended was held: with no new evidence, another Stop is no more reason
 * to give it than the first was, and it would run once more each time. A give `agy` turned away at the door
 * (`turnedAwayGive`) was not held, and does not spend the message.
 */
function isGivenBackHere(state: AcpSessionState, turn: GiveBackTurn, entry: QueuedUserAction): boolean {
  const { steer } = state;
  const back = steer.givenBack.get(entry.uuid);
  return (
    back !== undefined &&
    !steer.turnedAwayGive.has(entry.uuid) &&
    back.connection === recipientOf(state, turn) &&
    back.reads === steer.ownReads
  );
}

/**
 * Counts each message given again at the turn's end against the `agy` that let it go (`holderOf`), with `ownReads`: a
 * give `agy` turned away at the door is none, so a give-back counted before it stays, and none is counted for it.
 */
function noteGivenBack(
  state: AcpSessionState,
  live: LiveSession,
  given: { readonly unread: readonly QueuedUserAction[]; readonly again: readonly QueuedUserAction[] },
): void {
  const { steer } = state;
  for (const entry of given.unread) {
    const isGivenAgain = given.again.includes(entry);
    const isKept = isGivenAgain && steer.turnedAwayGive.has(entry.uuid);
    if (!isKept) {
      if (isGivenAgain && isAwaitingRead(steer.reads, entry.uuid)) {
        steer.givenBack.set(entry.uuid, { connection: holderOf(state, live), reads: steer.ownReads });
      } else {
        steer.givenBack.delete(entry.uuid);
      }
    }
  }
}

const NOT_RUN_REASON =
  "agy was sent this message twice and showed no sign of reading it either time, so it was not sent a third time";

/**
 * The messages `agy` let go of unread again once given back (`spent`), answered behind the turn's result as a Stop's
 * are (`isAnsweredAsStopped`): stopped when the turn was, by the person or `agy`, else not run. Never shown, each leaves
 * Desktop's queue now, while the `agy` given it is live (`isGivenBackHere`), not when the runner reaches it.
 */
function answerSpent(state: AcpSessionState, spent: readonly QueuedUserAction[], answer: AcpAnswer): void {
  const isCancelled = answer.kind === "result" && answer.result.stopReason === "cancelled";
  let notRunReason: string | undefined = NOT_RUN_REASON;
  if (isCancelled || state.promptStop?.isStopped === true) {
    notRunReason = undefined;
  }
  for (const entry of spent) {
    recordUnshownGone(state, entry);
    state.stoppedMessages ??= new Set();
    state.stoppedMessages.add(entry.uuid);
    requeueInSendOrder(state, { ...entry, isHeldByAgy: undefined, isQueued: false, notRunReason });
  }
}

export { answerSpent, holderOf, isGivenBackHere, noteGivenBack };
