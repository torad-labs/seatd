import type { AgentAnswer } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { warnPerson } from "./acp-person-notice.service.ts";
import { isAwaitingRead } from "./acp-prompt-reads.policy.ts";
import { requeueInSendOrder } from "./acp-requeue.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isPersonsMessage, recordUnshownGone } from "./acp-stop-unsent.service.ts";
import { presentUserEntry } from "./acp-turn-prompt.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * The bound on giving a message `agy` let go of unread again (`givenBack`): no third give to one `agy` with no read of
 * its own seen since the first. A give is counted against the `agy` that held the message; at the end of the turn
 * that lets it go again, the bound asks whether the `agy` live then (`recipientOf`), the one it is given to next
 * unless that one is lost first, is that one. An `agy` started in place of one that exited holding it has not been
 * given it, and is, as the opening message of a turn `agy` was lost in is: whether it exited before the turn's end or
 * after, before the message reached it, the record names the one that exited, so the one in its place is given it at
 * most twice. A message it lets go of unread again is answered in place of a third give (`answerSpent`), and one the
 * person typed is shown to them all the same (`settleUnread`).
 */

/** The turn at whose end a message may be given again: the `agy` it ran on and how it ended. */
interface GiveBackTurn {
  readonly live: LiveSession;
  readonly answer: AgentAnswer;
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
 * `agy`'s own seen since: with no new evidence, another Stop is no more reason to give it than the first was.
 */
function isGivenBackHere(state: AcpSessionState, turn: GiveBackTurn, entry: QueuedUserAction): boolean {
  const { steer } = state;
  const back = steer.givenBack.get(entry.uuid);
  return back !== undefined && back.connection === recipientOf(state, turn) && back.reads === steer.ownReads;
}

/** Counts each message given again at the turn's end against the `agy` that let it go (`holderOf`), with `ownReads`. */
function noteGivenBack(
  state: AcpSessionState,
  live: LiveSession,
  given: { readonly unread: readonly QueuedUserAction[]; readonly again: readonly QueuedUserAction[] },
): void {
  const { steer } = state;
  for (const entry of given.unread) {
    if (given.again.includes(entry) && isAwaitingRead(steer.reads, entry.uuid)) {
      steer.givenBack.set(entry.uuid, { connection: holderOf(state, live), reads: steer.ownReads });
    } else {
      steer.givenBack.delete(entry.uuid);
    }
  }
}

const NOT_RUN_REASON =
  "agy was sent this message twice and showed no sign of reading it either time, so it was not sent a third time";
/** The line under a message of the person's that is shown though `agy` showed no read of it (`settleUnread`). */
const NOT_READ_NOTICE =
  "agy did not show that it read the message above, so it was not given a third time. It is yours to send again.";

/** Whether the turn was stopped, by the person or by `agy`: what it let go of unread is answered as stopped. */
function wasStopped(state: AcpSessionState, answer: AgentAnswer): boolean {
  const isCancelled = answer.kind === "result" && answer.result.stopReason === "cancelled";
  return isCancelled || state.promptStop?.isStopped === true;
}

/**
 * `entry`, which `agy` let go of unread once more, is answered in place of a third give, and `true` says the person
 * is shown it. A message the person typed must not vanish, whether the turn was stopped or failed: Desktop is shown
 * it as the person's own message, live and in the transcript, as one `agy` read is (`presentUserEntry`), and under
 * it one line saying `agy` did not show that it read it. The line goes to the person alone, as a warning frame: it
 * is in no prompt and no transcript row, so `agy` is never given it and no hand-over, export or compaction holds it.
 * The message's own words are a user row like any shown message's, which a later hand-over tells as what was said
 * before, never as a new prompt. A message that is not the person's is not shown and leaves Desktop's queue
 * (`recordUnshownGone`).
 */
function settleUnread(state: AcpSessionState, turn: GiveBackTurn, entry: QueuedUserAction): boolean {
  if (!isPersonsMessage(entry)) {
    recordUnshownGone(state, entry);
    return false;
  }
  // As a steered message is shown: what `agy` said before it is committed first.
  turn.live.drawer.flushOpenMessage("pause_turn");
  presentUserEntry(state, turn.live, entry).catch((error: unknown): void =>
    state.deps.log(`seatd-pipe: could not write an unread message's line: ${describeError(error)}`),
  );
  warnPerson(state, NOT_READ_NOTICE);
  return true;
}

/**
 * The messages `agy` let go of unread again once given back (`spent`), answered behind the turn's result as a Stop's
 * are (`isAnsweredAsStopped`). Each leaves Desktop's queue now, while the `agy` given it is live (`isGivenBackHere`),
 * not when the runner reaches it: shown, when it is the person's (`settleUnread`), and so never shown again, else
 * unshown. One shown is answered as stopped however the turn ended: the line under it has said why, once. One not
 * shown is answered as stopped when the turn was, by the person or `agy`, and past a failure with an error saying it
 * was not run, which is then the only word of it.
 */
function answerSpent(state: AcpSessionState, spent: readonly QueuedUserAction[], turn: GiveBackTurn): void {
  let notRunReason: string | undefined = NOT_RUN_REASON;
  if (wasStopped(state, turn.answer)) {
    notRunReason = undefined;
  }
  for (const entry of spent) {
    const isShown = settleUnread(state, turn, entry);
    let reason = notRunReason;
    if (isShown) {
      reason = undefined;
    }
    state.stoppedMessages ??= new Set();
    state.stoppedMessages.add(entry.uuid);
    requeueInSendOrder(state, {
      ...entry,
      isGivenAgain: undefined,
      isQueued: false,
      isReplayed: isShown || entry.isReplayed,
      notRunReason: reason,
    });
  }
}

export { answerSpent, holderOf, isGivenBackHere, NOT_READ_NOTICE, noteGivenBack, settleUnread };
