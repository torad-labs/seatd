import type { AcpAnswer } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { requeueInSendOrder, withdrawReadSteer } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { markPeerRead } from "./acp-peer-marks.service.ts";
import { isAwaitingRead, withJoinedTurnedAway } from "./acp-prompt-reads.policy.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import { isPersonsMessage } from "./acp-stop-unsent.service.ts";
import { showSteered } from "./acp-turn-prompt.service.ts";
import type { ActivePrompt, InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * When Desktop is told that a message given to `agy` during a running turn was taken in: at `agy`'s read of it.
 *
 * `agy` is given such a message the moment it arrives, and reads it only when the step it is in ends, which can be a
 * minute of thinking (agy 1.5.32; its changelog says the same). Its transcript shows the read as a step of its own
 * (`observeStepRead`, `observeInputRead`), and that is the only thing that says `agy` has the message. Until then
 * Desktop keeps the message in its waiting band, in its own words "reads this message at its next step", which is the
 * truth; its echo, the `isReplay` user line with the message's uuid, is what moves it into the conversation. So the
 * echo and the `dequeue` record are written at the read, in the order the messages were given (`showSteered`).
 *
 * At the turn's end, before its result, every message given in it is settled. One `agy` read is shown, and so is one
 * whose turn `agy` finished (`watchFinish`): `agy` ends a turn only once it has read every message given to it. A
 * person's message `agy` had not read when the turn was stopped or `agy` exited is not shown then, since `agy` has not
 * read it: it is the next turn at once, given to `agy` again and shown at `agy`'s read. A stopped `agy` keeps such a
 * message in its own queue and delivers it with its next prompt (agy 1.5.32), so it is not withdrawn, stopped or sent
 * now (`isHeldByAgy`); whether an `agy` resuming the conversation after one exited does too is not known
 * (`acp-read-table.service.ts`). Several such messages are given again as one prompt, in the order sent
 * (`takeHeldBehind`): given again one by one, `agy` acted on the first and only read the others (agy 1.5.32). The first
 * opens the turn and has its result; the others are shown at `agy`'s read, as steered ones are. A message from a peer
 * or the inbox is shown at the turn's end, as it always was.
 *
 * All of this needs `agy`'s reads to be seen: a transcript step of its conversation read (`isReadWatched`). Until one
 * is, a message is shown as it is given and a Stop ends the turn with nothing given again, as before reads were read.
 * So is a message first given to an `agy` started again that has shown no step of its own yet (`isAgyWatched`).
 */

/**
 * Watches the turn's `prompt` for `agy`'s finish, an `end_turn` on it while it is still the turn's newest prompt, and
 * for `agy` refusing it. Watched from the moment it is sent, so the marks are set
 * before the turn's end reads them.
 */
function watchFinish(state: AcpSessionState, prompt: ActivePrompt): void {
  void prompt.answer.then(
    (answer: AcpAnswer): void => {
      const isEndTurn = answer.kind === "result" && answer.result.stopReason === "end_turn";
      if (isEndTurn && state.steer.activePrompt === prompt) {
        state.steer.isFinishedByAgy = true;
      }
      if (answer.kind === "refused") {
        state.steer.turnedAway.add(prompt.uuid);
        state.steer.reads = withJoinedTurnedAway(state.steer.reads, prompt.uuid);
      }
    },
    (error: unknown): void => state.deps.log(`seatd-pipe: a prompt's answer failed: ${describeError(error)}`),
  );
}

/**
 * `agy`'s transcript shows it read the message `uuid`. Desktop is shown it, and every one given before it that `agy`
 * has read, unless a foreground tool's result is still to come.
 */
function noteSteerRead(
  state: AcpSessionState,
  uuid: string | undefined,
  options?: { readonly isByOrder?: boolean },
): void {
  const { steer } = state;
  // A read matched by order alone shows the message, and takes back no retry of one whose request failed: whether it
  // was that one's read is not known.
  if (uuid !== undefined && options?.isByOrder !== true) {
    // One waiting to be given again, refused or let go of unread, that `agy` read after all is shown, not given again.
    withdrawReadSteer(state, uuid);
  }
  if (uuid === undefined) {
    return;
  }
  // `agy`'s conversation holds a message it read, though Desktop was to be shown it already, as it was given with no
  // read to be seen (`showUnlessReadWatched`): one taken back after a crash is not handed it again.
  markPeerRead(state, uuid);
  if (steer.readSteers.has(uuid) || !steer.unshown.some((entry) => entry.uuid === uuid)) {
    return;
  }
  steer.readSteers.add(uuid);
  showSteered(state);
}

/**
 * The messages `given` to `agy` are shown as they are given while no read of `agy`'s can be seen (`isReadWatched`),
 * as the turn's own message is: with nothing to show a read, holding one back would hold it for good. One first given
 * to an `agy` that has shown no step of its own yet is too (`isWatched`, from `isAgyWatched`).
 */
function showUnlessReadWatched(
  state: AcpSessionState,
  given: readonly QueuedUserAction[],
  isWatched = state.steer.isReadWatched,
): void {
  if (isWatched || given.length === 0) {
    return;
  }
  for (const entry of given) {
    state.steer.readSteers.add(entry.uuid);
  }
  showSteered(state);
}

/**
 * `agy` read a prompt that gave several messages (`takeHeldBehind`): those given after its first are read with it, and
 * shown after it, in the order given.
 */
function noteJoinedRead(
  state: AcpSessionState,
  joined: readonly string[],
  options?: { readonly isByOrder?: boolean },
): void {
  const { unreadPrompts } = state.steer;
  for (const uuid of joined) {
    if (unreadPrompts.includes(uuid)) {
      unreadPrompts.splice(unreadPrompts.indexOf(uuid), 1);
    }
    noteSteerRead(state, uuid, options);
  }
}

/** Whether `agy` read `entry` by the turn's end: its transcript showed it, or `agy` finished a turn it held it in. */
function isReadByEnd(state: AcpSessionState, entry: QueuedUserAction): boolean {
  const { steer } = state;
  return (
    steer.readSteers.has(entry.uuid) || (steer.isFinishedByAgy && isAwaitingRead(steer.reads, entry.uuid))
  );
}

/** `agy` let go of what it had not read: the turn was stopped, by the person or by `agy`, or `agy` is gone. */
function isLetGo(state: AcpSessionState, answer: AcpAnswer): boolean {
  const isCancelled = answer.kind === "result" && answer.result.stopReason === "cancelled";
  return answer.kind === "ended" || isCancelled || state.promptStop?.isStopped === true;
}

/**
 * `agy` finished a turn, having read every prompt it held, the copies it kept unread at a Stop among them: a message
 * still waiting to be given again for such a copy (`isHeldByAgy`) was read with it, and is shown, not run.
 */
function showKeptCopies(state: AcpSessionState): void {
  const read = state.queuedActions.filter(
    (action): action is QueuedUserAction =>
      action.kind === "user" && action.isHeldByAgy === true && isAwaitingRead(state.steer.reads, action.uuid),
  );
  for (const action of read) {
    state.steer.readSteers.add(action.uuid);
    withdrawReadSteer(state, action.uuid);
  }
}

/**
 * Puts the messages `agy` let go of unread back in the queue as the next turn, in the order sent, but behind the
 * answers a Stop owes the messages of the turn it ended (`stoppedMessages`): those belong to that turn and come first.
 */
function requeueHeld(state: AcpSessionState, entries: readonly QueuedUserAction[]): void {
  for (const entry of entries) {
    requeueInSendOrder(state, { ...entry, isHeldByAgy: true });
  }
  const { queuedActions } = state;
  const isStoppedAnswer = (action: QueuedAction): boolean =>
    action.kind === "user" && state.stoppedMessages?.has(action.uuid) === true;
  const ahead = queuedActions
    .slice(0, queuedActions.findLastIndex(isStoppedAnswer))
    .filter((action) => action.kind === "user" && action.isHeldByAgy === true);
  if (ahead.length === 0) {
    return;
  }
  const rest = queuedActions.filter((action) => !ahead.includes(action));
  rest.splice(rest.findLastIndex(isStoppedAnswer) + 1, 0, ...ahead);
  queuedActions.splice(0, queuedActions.length, ...rest);
}

/**
 * The turn ends with `answer`, its result next: each message given in it `agy` read is shown. A person's message `agy`
 * did not read is the next turn: `agy` let go of it, stopped or gone, or failed the turn holding it, and the copy it
 * keeps it reads with its next prompt and does not act on (agy 1.5.32). So it is given again, in the next turn's prompt
 * (`takeHeldBehind`), and shown at `agy`'s read, of the copy it kept, by the same `agy` or one resuming its
 * conversation, or of the new one on a new conversation (`watchConversation`). The turn's own message (`uuid`) given
 * again is so too when `agy` lets go of it unread once more: the turn then has no result, and `true` says so.
 */
function settleSteersAtTurnEnd(
  state: AcpSessionState,
  live: LiveSession,
  turn: { readonly answer: AcpAnswer; readonly uuid: string },
): boolean {
  const { answer, uuid } = turn;
  const { steer } = state;
  if (steer.isFinishedByAgy) {
    showKeptCopies(state);
  }
  // With no read to be seen, nothing says `agy` has not read a message, so none is given again.
  const unread = steer.unshown.filter(
    (entry) => steer.isReadWatched && isPersonsMessage(entry) && !isReadByEnd(state, entry),
  );
  for (const entry of steer.unshown) {
    if (!unread.includes(entry)) {
      steer.readSteers.add(entry.uuid);
    }
  }
  steer.unshown.splice(0, steer.unshown.length, ...steer.unshown.filter((entry) => !unread.includes(entry)));
  showSteered(state, live);
  steer.readSteers.clear();
  // One given again already is the turn that just ended: its result is that message's, and it is not run once more,
  // unless `agy` let go of it again before reading it.
  const isGivenBack = isLetGo(state, answer) && unread.some((entry) => entry.uuid === uuid);
  const again = unread.filter((entry) => entry.isHeldByAgy !== true || isGivenBack);
  if (steer.isFinishedByAgy) {
    // `agy` has read all it held: no copy it kept, nor one a lost `agy` kept, is still to be read.
    steer.parked = [];
    steer.lostCopies = [];
  }
  requeueHeld(state, again);
  if (again.length > 0) {
    state.deps.log(`seatd-pipe: ${again.length} message(s) agy had not read when its turn ended run next`);
    state.kickActions();
  }
  return isGivenBack;
}

/**
 * The messages `agy` let go of unread waiting in the queue, taken out of it in its order, to be given in the prompt of
 * the turn about to begin: `agy` reads the copies it kept of them all with that prompt, whatever waits between them.
 * None join a message from the inbox (`pending`), whose prompt is its own.
 */
function takeHeldBehind(state: AcpSessionState, pending: InboxPrompt | undefined): QueuedUserAction[] {
  const held: QueuedUserAction[] = [];
  const kept: QueuedAction[] = [];
  for (const action of state.queuedActions) {
    if (pending === undefined && isHeldMessage(action)) {
      held.push(action);
    } else {
      kept.push(action);
    }
  }
  state.queuedActions.splice(0, state.queuedActions.length, ...kept);
  return held;
}

function isHeldMessage(action: QueuedAction): action is QueuedUserAction {
  return action.kind === "user" && action.isHeldByAgy === true && isPersonsMessage(action);
}

/**
 * A turn's message (`own`) `agy` already holds, as when it is given again, and those given in its prompt after it
 * (`joined`) are each shown when `agy` reads them, not before. The turn's result is its own message's; one given with
 * it is a steered message of the turn, run next if `agy` lets go of it unread again.
 */
function showAtRead(
  state: AcpSessionState,
  own: QueuedUserAction,
  joined: readonly QueuedUserAction[],
): void {
  const held = [own].filter((entry) => entry.isHeldByAgy === true && state.steer.isReadWatched);
  const others = joined.map(asJoined);
  state.steer.unshown.push(...held, ...others);
  showUnlessReadWatched(state, others);
}

/** A message given in a prompt after its first: shown at `agy`'s read, and given again if that turn lets go of it. */
function asJoined(entry: QueuedUserAction): QueuedUserAction {
  return { ...entry, isHeldByAgy: undefined };
}

/**
 * The person's messages to give with the turn's message (`entry`) to the `agy` opened in place of the lost one: those
 * its prompt gave after it (`joined`) whose read in that prompt has not shown, and those steered into the turn and not
 * read. Read only from the copy the lost one kept, a message is not acted on (agy 1.5.32); read in that prompt, it was.
 */
function joinUnreadSteers(
  state: AcpSessionState,
  lost: { readonly entry: QueuedUserAction; readonly joined: readonly QueuedUserAction[] },
): QueuedUserAction[] {
  const { unshown, readSteers } = state.steer;
  const unread = unshown.filter(
    (entry) => entry.uuid !== lost.entry.uuid && isPersonsMessage(entry) && !readSteers.has(entry.uuid),
  );
  for (const [at, entry] of unshown.entries()) {
    if (unread.includes(entry)) {
      unshown[at] = asJoined(entry);
    }
  }
  const isUnreadSteer = (given: QueuedUserAction): boolean =>
    unread.some((entry) => entry.uuid === given.uuid);
  const again = lost.joined.filter(
    (given) => isAwaitingRead(state.steer.reads, given.uuid) && !isUnreadSteer(given),
  );
  return [...again, ...unread];
}

export {
  joinUnreadSteers,
  noteJoinedRead,
  noteSteerRead,
  settleSteersAtTurnEnd,
  showAtRead,
  showUnlessReadWatched,
  takeHeldBehind,
  watchFinish,
};
