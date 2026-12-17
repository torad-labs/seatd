import type { AcpAnswer } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { isPromptNotAdmitted } from "./acp-inbox-cancel.service.ts";
import { requeueInSendOrder, withdrawReadSteer } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { markPeerRead } from "./acp-peer-marks.service.ts";
import { isAwaitingRead } from "./acp-prompt-reads.policy.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import { isPersonsMessage } from "./acp-stop-unsent.service.ts";
import { showSteered } from "./acp-turn-prompt.service.ts";
import type { ActivePrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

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
 * whose turn `agy` finished (`watchFinish`): `agy` ends a turn only once it has read every message given to it. A person's message
 * `agy` had not read when the turn was stopped or `agy` exited is not shown then, since `agy` has not read it: it is
 * the next turn at once, given to `agy` again and shown at `agy`'s read. `agy` keeps such a message in its own queue,
 * on disk, and delivers it with the next prompt of its conversation, also after it exits and is resumed (agy 1.5.32),
 * so it is not withdrawn, stopped or sent now (`isHeldByAgy`). A message from a peer or the inbox is shown at the
 * turn's end, as it always was.
 */

/**
 * Watches the turn's `prompt` for `agy`'s finish, an `end_turn` on it while it is still the turn's newest prompt, and
 * for the `agy` holding it being gone before it answered, or turning it away. Watched from the moment it is sent, so the marks are set
 * before the turn's end reads them.
 */
function watchFinish(state: AcpSessionState, prompt: ActivePrompt): void {
  void prompt.answer.then(
    (answer: AcpAnswer): void => {
      const isEndTurn = answer.kind === "result" && answer.result.stopReason === "end_turn";
      if (isEndTurn && state.steer.activePrompt === prompt) {
        state.steer.isFinishedByAgy = true;
      }
      if (answer.kind === "ended") {
        state.steer.endedPrompts.add(prompt.uuid);
      }
      if (isPromptNotAdmitted(answer)) {
        state.steer.turnedAway.add(prompt.uuid);
      }
    },
    (error: unknown): void => state.deps.log(`seatd-pipe: a prompt's answer failed: ${describeError(error)}`),
  );
}

/**
 * `agy`'s transcript shows it read the message `uuid`. Desktop is shown it, and every one given before it that `agy`
 * has read, unless a foreground tool's result is still to come.
 */
function noteSteerRead(state: AcpSessionState, uuid: string | undefined): void {
  const { steer } = state;
  if (uuid !== undefined) {
    // One waiting to be given again, which `agy` read from the copy it kept, is shown and not given again.
    withdrawReadSteer(state, uuid);
  }
  if (
    uuid === undefined ||
    steer.readSteers.has(uuid) ||
    !steer.unshown.some((entry) => entry.uuid === uuid)
  ) {
    return;
  }
  markPeerRead(state, uuid);
  steer.readSteers.add(uuid);
  showSteered(state);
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
 * did not read is the next turn when `agy` let go of it, stopped or gone: given again, it is read with the copy `agy`
 * kept, by the same `agy` or by one that resumes its conversation, or once by one on a new conversation
 * (`watchConversation`). Otherwise the same `agy` still holds it, unread (it answered the prompt as a newer one came,
 * and then failed that one), and it is shown at `agy`'s read in a later turn.
 */
function settleSteersAtTurnEnd(state: AcpSessionState, live: LiveSession, answer: AcpAnswer): void {
  const { steer } = state;
  if (steer.isFinishedByAgy) {
    showKeptCopies(state);
  }
  const unread = steer.unshown.filter((entry) => isPersonsMessage(entry) && !isReadByEnd(state, entry));
  for (const entry of steer.unshown) {
    if (!unread.includes(entry)) {
      steer.readSteers.add(entry.uuid);
    }
  }
  steer.unshown.splice(0, steer.unshown.length, ...steer.unshown.filter((entry) => !unread.includes(entry)));
  showSteered(state, live);
  steer.readSteers.clear();
  // One given again already is the turn that just ended: its result is that message's, and it is not run once more.
  const steered = unread.filter((entry) => entry.isHeldByAgy !== true);
  if (steer.isFinishedByAgy) {
    steer.parked = [];
  }
  const isHeld = (entry: QueuedUserAction): boolean =>
    !(isLetGo(state, answer) || steer.endedPrompts.has(entry.uuid)) &&
    isAwaitingRead(steer.reads, entry.uuid);
  const held = steered.filter(isHeld);
  const again = steered.filter((entry) => !held.includes(entry));
  steer.endedPrompts.clear();
  steer.unshown.push(...held);
  requeueHeld(state, again);
  if (again.length > 0) {
    state.deps.log(`seatd-pipe: ${again.length} message(s) agy had not read when its turn ended run next`);
    state.kickActions();
  }
}

/** A message `agy` already holds is given again as its turn: it is shown when `agy` reads it, not before. */
function showAtRead(state: AcpSessionState, entry: QueuedUserAction): void {
  state.steer.unshown.push(entry);
}

export { noteSteerRead, settleSteersAtTurnEnd, showAtRead, watchFinish };
