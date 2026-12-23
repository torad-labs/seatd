import type { AcpAnswer } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import type { ActivePrompt, TurnSteerState } from "./acp-turn-steer.types.ts";

/*
 * Where a running `agy acp` turn ends for Desktop: on the last outstanding prompt's answer, or at `agy`'s reply, which
 * `agy` gives while commands it sent to the background still hold that prompt open (`acp-turn-steer.service.ts` says
 * why). The rule: the turn ends at `agy`'s reply once `agy` has read the turn's prompts and no permission or question
 * card is open. Whatever calls are still open then are not asked about. `agy` writes no model step while a call of the
 * step before still runs in the foreground, so a reply, a step with no call, is its own word that every call before it
 * finished or went to the background (`agy-reply-law.policy.ts`, checked against recorded conversations by
 * `scripts/agy-reply-law.ts`). A call still open is shown as one the turn ended while `agy` still ran it, and its row
 * stays listed until `agy` reports it (`acp-task-unconfirmed.service.ts`). Only a transcript record takes a reply
 * back; an ACP line after it puts the end off by the settle wait, once in all, and never holds the turn open
 * (`acp-turn-reply.service.ts`). A prompt the turn ended at its reply on is held until `agy` answers it, so the next
 * Desktop turn knows `agy` still has it.
 */

/** The answer a Desktop turn ends on when `agy` gave its reply and background work holds the prompt open. */
const REPLIED: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };

/**
 * True while `agy` has not read a prompt the turn still waits on. A prompt whose request `agy` refused is no longer
 * one of those, read or not: nothing more comes of that request.
 */
function awaitsRead(steer: TurnSteerState): boolean {
  let waited = steer.activePrompt;
  while (waited !== undefined) {
    if (steer.unreadPrompts.includes(waited.uuid)) {
      return true;
    }
    waited = waited.previous;
  }
  return false;
}

/**
 * True when `agy`'s reply may end the turn: `agy` has read every prompt the turn waits on, no permission or question
 * card is open, and `agy` can accept a fresh `session/prompt` if the Desktop turn closes while `agy` holds the current
 * prompt open. Open calls are not asked about: by `agy`'s own loop none runs in the foreground once it replied.
 */
function isReplyReadyToEnd(state: AcpSessionState): boolean {
  const { steer } = state;
  return (
    state.isTurnRunning &&
    !awaitsRead(steer) &&
    state.deps.canSteerTurns === true &&
    steer.replied !== undefined &&
    state.pendingPermissions.size === 0
  );
}

/**
 * True once `agy`'s ACP stream has caught up with its transcript: it announced every call the transcript says the
 * turn made, and answered every one it announced. Until then the turn's end waits the settle wait, which lets an
 * announcement or an answer that lags the transcript arrive inside the turn, where it is drawn as the turn's own.
 */
function isAcpCaughtUp(state: AcpSessionState): boolean {
  const { openForegroundTools, background } = state.steer;
  return openForegroundTools.size === 0 && background.announced.size >= background.callsMade;
}

/**
 * True when a reply ends the Desktop turn at once rather than after the settle wait: the drawer knows background work
 * holds `session/prompt` open, and `agy`'s ACP stream has caught up with its transcript.
 */
function isReplyTheTurnsEnd(state: AcpSessionState): boolean {
  return isReplyReadyToEnd(state) && isAcpCaughtUp(state) && state.live?.drawer.hasBackgroundWork() === true;
}

/** Ends the Desktop turn at `agy`'s reply: from here what `agy` streams is its own, never this turn's. */
function endTurnAtReply(state: AcpSessionState): void {
  if (isReplyTheTurnsEnd(state)) {
    moveTurn(state, "replied");
    state.steer.replied?.resolve();
  }
}

/**
 * Ends the Desktop turn after a no-tool-call reply step settled with no `session/prompt` answer (hidden background
 * work such as `send_message` to an existing subagent, a scheduled timer, or a task resumed across restarts).
 */
function endTurnAtSettledReply(state: AcpSessionState): void {
  if (isReplyReadyToEnd(state)) {
    moveTurn(state, "replied");
    state.steer.replied?.resolve();
  }
}

/** True while this request still belongs to the running turn, including a handoff awaiting its read. */
function isPromptOfTurn(steer: TurnSteerState, prompt: ActivePrompt): boolean {
  let waited = steer.activePrompt;
  while (waited !== undefined) {
    if (waited === prompt) {
      return true;
    }
    waited = waited.previous;
  }
  return false;
}

function omitPrompt(steer: TurnSteerState, prompt: ActivePrompt): void {
  if (steer.activePrompt === prompt) {
    steer.activePrompt = prompt.previous;
    return;
  }
  let later = steer.activePrompt;
  while (later !== undefined) {
    if (later.previous === prompt) {
      later.previous = prompt.previous;
      return;
    }
    later = later.previous;
  }
}

/**
 * Two steers sent together can be taken in reverse order: agy answers the opener and the last steer
 * end_turn, then keeps working on the first steer. Keep that request at the head for Stop and the final
 * answer. The other request still belongs to the turn: its message has not necessarily been read.
 */
function notePromptAnswer(steer: TurnSteerState, prompt: ActivePrompt, answer: AcpAnswer): void {
  prompt.isAnswered = true;
  if (!isPromptOfTurn(steer, prompt)) {
    return;
  }
  if (!isNativeEndTurn(answer)) {
    if (steer.inboxPrompts.has(prompt.uuid)) {
      steer.inboxByRead.add(prompt.uuid);
    }
    return;
  }
  // A steer turned away at the door may have been admitted again within this turn.
  steer.inboxByRead.delete(prompt.uuid);
  const pending = steer.inboxPrompts.get(prompt.uuid);
  if (pending !== undefined) {
    steer.inboxAtEnd.add(pending);
  }
  if (steer.activePrompt !== prompt) {
    return;
  }
  let running = prompt.previous;
  while (running?.isAnswered === true) {
    running = running.previous;
  }
  if (running !== undefined) {
    omitPrompt(steer, running);
    running.previous = prompt;
    steer.activePrompt = running;
    return;
  }
  // Keep the native finish separate from the turn's result. A refused opener
  // can override that result without settling any of the steered prompts.
  steer.nativeFinish = answer;
  const held = steer.reads.sent.flatMap((sent) => [sent.uuid, ...sent.joined]);
  // Positional reads consume the read queue, not the receipt for a native handoff.
  for (const receipt of steer.inboxAtEnd) {
    held.push(receipt.uuid);
  }
  steer.readAtFinish = new Set(
    held.filter((uuid) => !(steer.turnedAway.has(uuid) || steer.inboxByRead.has(uuid))),
  );
}

/** A prompt superseded by a steer resolves silently. Keep waiting for the request agy still holds. */
async function settledPromptAnswer(state: AcpSessionState, onSettled: () => void): Promise<AcpAnswer> {
  const current = state.steer.activePrompt;
  if (current === undefined) {
    onSettled();
    return { kind: "ended" };
  }
  const answer = await current.answer;
  if (state.steer.activePrompt !== current) {
    return await settledPromptAnswer(state, onSettled);
  }
  onSettled();
  return answer;
}

/** Keeps the prompt `agy` holds open after the turn ended at its reply, until `agy` answers it. */
function holdPrompt(state: AcpSessionState, held: ActivePrompt | undefined): void {
  state.steer.heldPrompt = held;
  void held?.answer.then(
    (settled: AcpAnswer): void => {
      if (state.steer.heldPrompt === held) {
        state.steer.heldPrompt = undefined;
      }
      state.wakeup?.onHeldPromptAnswered();
      if (settled.kind !== "result") {
        state.deps.log(`seatd-pipe: the prompt agy held open after its reply ended as ${settled.kind}`);
      }
    },
    (error: unknown): void => {
      if (state.steer.heldPrompt === held) {
        state.steer.heldPrompt = undefined;
      }
      state.deps.log(
        `seatd-pipe: the prompt agy held open after its reply rejected: ${describeError(error)}`,
      );
    },
  );
}

/** True while `agy` holds open a prompt whose Desktop turn ended at its reply. */
function isPromptHeld(state: AcpSessionState): boolean {
  return state.steer.heldPrompt !== undefined;
}

/**
 * Resolves with the answer that ends the Desktop turn: the last outstanding prompt's, or the reply's end once `agy` has
 * given its reply and only background work holds the prompt open. From then on the turn takes no message: its
 * `replied` is retired, which closes it to steers (`steerableHead`), so a message queued or given back after its end
 * was decided, a steer `agy` refused once the prompt before it was answered included, opens the next turn rather than
 * joining one whose result is on its way while `agy` holds it.
 */
async function turnAnswer(state: AcpSessionState): Promise<AcpAnswer> {
  const { replied } = state.steer;
  // The turn takes no steer once its last prompt is answered: one sent before the turn's end reads that answer would
  // be left out of the turn's result (`steerableHead` steers only while `replied` is set).
  const close = (): void => {
    if (state.steer.replied === replied) {
      state.steer.replied = undefined;
    }
  };
  if (replied === undefined) {
    return await settledPromptAnswer(state, close);
  }
  const answer = await Promise.race([settledPromptAnswer(state, close), replied.promise.then(() => REPLIED)]);
  if (answer === REPLIED) {
    holdPrompt(state, state.steer.activePrompt);
  }
  close();
  return answer;
}

/** The reply timer's synthetic end-turn result is not a native acknowledgment. */
function isNativeEndTurn(answer: AcpAnswer): boolean {
  return answer !== REPLIED && answer.kind === "result" && answer.result.stopReason === "end_turn";
}

function namesUsage(answer: AcpAnswer): boolean {
  return answer.kind === "result" && answer.result.usage !== undefined;
}

/**
 * Whether this answer alone shows that the agent finished. An end_turn that names no usage does not when the agent says
 * it names what each turn used: a killed `agy` answers so (agy 1.6.2).
 */
function isOwnFinish(live: LiveSession, answer: AcpAnswer): boolean {
  return isNativeEndTurn(answer) && (namesUsage(answer) || !live.hasTurnUsage);
}

export {
  endTurnAtReply,
  endTurnAtSettledReply,
  isAcpCaughtUp,
  isNativeEndTurn,
  isOwnFinish,
  isPromptHeld,
  isPromptOfTurn,
  isReplyReadyToEnd,
  isReplyTheTurnsEnd,
  namesUsage,
  notePromptAnswer,
  omitPrompt,
  REPLIED,
  turnAnswer,
};
