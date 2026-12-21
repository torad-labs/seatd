import type { AcpAnswer } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { answerSpent, isGivenBackHere, noteGivenBack } from "./acp-give-back.service.ts";
import { isPromptNotAdmitted } from "./acp-inbox-cancel.service.ts";
import { requeueInSendOrder, withdrawReadSteer } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { markPeerRead } from "./acp-peer-marks.service.ts";
import { isAwaitingRead, withJoinedTurnedAway } from "./acp-prompt-reads.policy.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import { isPersonsMessage, recordUnshownGone } from "./acp-stop-unsent.service.ts";
import { showSteered } from "./acp-turn-prompt.service.ts";
import type { ActivePrompt, InboxPrompt, QueuedUserAction, TurnSteerState } from "./acp-turn-steer.types.ts";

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
 * A read seen decides, and a turn that ends as `agy` finishes it is a read of all it held. A person's message with
 * neither is given again, however the turn ended: `agy` takes a message in only at a read, so with none seen it did not
 * act on it. How the turn ended decides only for the turn's own message given again already: `agy` letting go of it
 * once more, stopped by the person or by itself or gone (`isLetGo`), gives it again, and a failure ends it with the
 * failure's result. To the `agy` a message would go to at the turn's end (`recipientOf`), it is given back only once
 * without a read of that `agy`'s own seen since (`givenBack`); one it lets go of unread again is answered in place of
 * a third give (`answerSpent`). The transcript is evidence of reads alone: a message steered for the first time to an `agy` that has shown no read of its own prompts yet
 * (`isAgyWatched`) is shown as it is given and not given again, and while no `agy` of the session has shown a read
 * of its own (`isReadWatchable`) every message is, as before reads were read.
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
        // It has read every prompt it held: those, and not one it turned away or was given after this finish.
        const held = state.steer.reads.sent.flatMap((sent) => [sent.uuid, ...sent.joined]);
        state.steer.readAtFinish = new Set(held.filter((uuid) => !state.steer.turnedAway.has(uuid)));
      }
      // Only a prompt `agy` turned away at the door, saying it never took it, is none: a refusal with another error
      // is agy failing the prompt it took, which it may have held and acted on.
      if (answer.kind === "refused" && isPromptNotAdmitted(answer)) {
        state.steer.turnedAway.add(prompt.uuid);
        const sent = state.steer.reads.sent.findLast((entry) => entry.uuid === prompt.uuid);
        for (const uuid of [prompt.uuid, ...(sent?.joined ?? [])]) {
          state.steer.turnedAwayGive.add(uuid);
          // A message shown as given, as one is while no read of this `agy`'s can be seen (`showUnlessReadWatched`),
          // and not shown yet, was never taken: given again, it waits for the read of that give, as any give does.
          if (state.steer.unshown.some((entry) => entry.uuid === uuid)) {
            state.steer.readSteers.delete(uuid);
          }
        }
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
    if (state.live !== undefined) {
      state.interaction.confirm(state.live.connection, { input: uuid, evidence: "read" });
    }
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
 * The messages `given` to `agy` are shown as they are given while no read of `agy`'s can be seen (`isAgyWatched`),
 * as the turn's own message is: with nothing to show a read, holding one back would hold it for good.
 */
function showUnlessReadWatched(
  state: AcpSessionState,
  given: readonly QueuedUserAction[],
  isWatched: boolean,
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
 * The transcript showed a read matched to one of this `agy`'s own prompts, by its whole text or a cut one: its reads
 * can be seen (`isAgyWatched`), and a give again to it waits on no more evidence than this (`givenBack`).
 */
function noteOwnRead(steer: TurnSteerState): void {
  steer.isAgyWatched = true;
  steer.ownReads += 1;
}

/**
 * Whether any read of `agy`'s can be seen: its transcript is watched (no `--agy-reads=off`, and one was found), and an
 * `agy` of this session has shown a read of its own prompt (`ownReads`).
 */
function isReadWatchable(state: AcpSessionState): boolean {
  return state.deps.wakeupWatch !== undefined && state.steer.ownReads > 0;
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
    steer.readSteers.has(entry.uuid) ||
    (steer.isFinishedByAgy && steer.readAtFinish.has(entry.uuid) && isAwaitingRead(steer.reads, entry.uuid))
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
 * The person's messages `agy` did not read by the turn's end: none while no read of `agy`'s can be seen at all. Each is
 * given again, or is the turn's own message whose result the turn has. One given back to this `agy` already
 * (`isGivenBackHere`) is not given again, and is answered after the turn's result (`answerSpent`).
 */
function unreadAtEnd(state: AcpSessionState): QueuedUserAction[] {
  return state.steer.unshown.filter(
    (entry) => isReadWatchable(state) && isPersonsMessage(entry) && !isReadByEnd(state, entry),
  );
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
  const unread = unreadAtEnd(state);
  for (const entry of steer.unshown) {
    if (!unread.includes(entry)) {
      steer.readSteers.add(entry.uuid);
      steer.givenBack.delete(entry.uuid);
    }
  }
  steer.unshown.splice(0, steer.unshown.length, ...steer.unshown.filter((entry) => !unread.includes(entry)));
  showSteered(state, live);
  steer.readSteers.clear();
  // One given again already is the turn that just ended: its result is that message's, and it is not run once more,
  // unless `agy` let go of it again before reading it, and then not to an `agy` it was given back to already.
  const isGivenBack =
    isLetGo(state, answer) &&
    unread.some((entry) => entry.uuid === uuid && !isGivenBackHere(state, { live, answer }, entry));
  const again = unread.filter(
    (entry) =>
      (entry.isHeldByAgy !== true || isGivenBack) && !isGivenBackHere(state, { live, answer }, entry),
  );
  const own = unread.find((entry) => entry.uuid === uuid);
  if (own !== undefined && !isGivenBack) {
    // Given again and never shown, as `agy` did not read it: its turn's result answers it, and it leaves the queue.
    recordUnshownGone(state, own);
  }
  if (steer.isFinishedByAgy) {
    // `agy` has read all it held: no copy it kept, nor one a lost `agy` kept, is still to be read.
    steer.parked = [];
    steer.lostCopies = [];
  }
  const spent = unread.filter((entry) => entry.uuid !== uuid && !again.includes(entry));
  answerSpent(state, spent, answer);
  requeueHeld(state, again);
  noteGivenBack(state, live, { unread, again });
  if (again.length > 0) {
    state.deps.log(`seatd-pipe: ${again.length} message(s) agy had not read when its turn ended run next`);
  }
  if (again.length + spent.length > 0) {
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
  const held = [own].filter((entry) => entry.isHeldByAgy === true && isReadWatchable(state));
  const others = joined.map(asJoined);
  state.steer.unshown.push(...held, ...others);
  showUnlessReadWatched(state, others, isReadWatchable(state));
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
  isReadWatchable,
  joinUnreadSteers,
  noteJoinedRead,
  noteOwnRead,
  noteSteerRead,
  settleSteersAtTurnEnd,
  showAtRead,
  showUnlessReadWatched,
  takeHeldBehind,
  watchFinish,
};
