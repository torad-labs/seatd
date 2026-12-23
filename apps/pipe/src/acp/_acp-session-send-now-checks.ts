import {
  answeredIdOf,
  echoedOf,
  resultOf,
  type Trace,
  type TraceEvent,
  withdrawnOf,
} from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { noteBarrier } from "./_acp-session-send-now-barriers.ts";
import {
  isHalted,
  isLostGiveBackReopening,
  isStopPaid,
  type OpenTurn,
  onApplied,
  onCancel,
  onTooLate,
  onWithdrawalAnswered,
  type Pressed,
  report,
  type SendNowWalk,
  turnOf,
} from "./_acp-session-send-now-state.ts";
import { createAgyActivity } from "./_acp-session-stop-checks.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A Send now answered `applied` takes effect in the turn it was pressed in, stated from the person's side, as the
 * Send now table promises it (`acp-send-now.policy.ts`):
 * - the Desktop turn open as Desktop was answered, unless a Stop already reached it, is stopped: a `session/cancel`
 *   reaches `agy` while it is open, or its result says it was stopped, or `agy` took no prompt in it at all (it
 *   refused each at the door), so no work ran to stop, or the cancel reached an `agy` running nothing, each prompt of
 *   the turn over by then or refused at the door. Followed by the turn, not by the `agy` holding it, so a turn
 *   whose `agy` was lost and is being opened again to be given its prompt owes the stop too. One exception, the
 *   table's `next-stop-when-admitted`: while the moved message's UserPromptSubmit hooks are still deciding, the turn
 *   may end on its own first (`hooks` events; the generated model runs no hooks, so it records none);
 * - of the messages waiting as Desktop was answered, the one Send now moved is the first `agy` is given, and none `agy`
 *   had let go of unread opens a turn ahead of it. A message `agy` refused at the door and given again later waits
 *   again until then; one never given again answers to the outcome rule, not to a waiting one. A steer shown and then
 *   refused, not read, waits again in the queue in the order sent, so a `too_late` behind it was right only if a change
 *   still waiting its turn at the press (of mode, model or effort, not yet sent to `agy`:
 *   `_acp-session-send-now-barriers.ts`) waits between them, which the moved message may not pass: else it went ahead
 *   of the steer. The message that opened the open turn stays taken while that turn is open, refused or not: the turn
 *   gives it again itself; only once the turn ends without that does it wait.
 *   Pressed with no turn open, one message already on its way to `agy` may open a turn first, if that turn is
 *   stopped, or `agy` took nothing in it: the table counts that message's turn as work about to run.
 * A turn is open until its result. One that ends with none is over once its message goes again with the next turn
 * (`isTurnGivenBack`), or once a press finds the next message taken (`atPress.taken`): the runner takes one only when
 * the turn before is over. One `agy` cancelled on its own, whose message then opens the next, is followed as one turn.
 * An `applied` no longer binds once Desktop changes what it asked (a Stop, a withdrawal, a later Send now answered
 * `applied`), or once the message is answered without reaching `agy`, as one that could not run.
 * A `too_late` answer moves nothing, which the order the messages reach `agy` in already holds; it is the wrong answer
 * on the message that is the next to run, waiting for no message before it, while a turn is open or while `agy` is open
 * with no request unanswered, so nothing can have taken it: there, nothing stood in the way of `applied`. A message
 * given to `agy` whose echo Desktop has not been shown yet is still before it: `agy` has not read it, and a Stop for
 * the message sent now makes it the next turn (`settleSteersAtTurnEnd`). A message whose hooks were heard from is
 * left out, since they may hold it behind a change.
 */

/** The last prompt that carried each Desktop message, over the whole run. */
function lastPromptsOf(trace: Trace): ReadonlyMap<string, number> {
  const last = new Map<string, number>();
  for (const event of trace) {
    if (event.kind === "prompt" && event.message !== undefined) {
      last.set(event.message, event.prompt);
    }
  }
  return last;
}

function onResult(walk: SendNowWalk, result: NonNullable<ReturnType<typeof resultOf>>): void {
  const { pressed, open } = walk;
  if (pressed !== undefined && result.uuid === pressed.uuid) {
    // Answered without `agy`, as a message that could not run: nothing went ahead of it.
    walk.pressed = undefined;
  }
  if (open === undefined || result.uuid !== open.opener) {
    return;
  }
  walk.open = undefined;
  returnRefused(walk, open.opener, open.refusedOpener);
  open.isStopped ||= result.isStopped;
  if (walk.pressed?.first === open) {
    onFirstEnded(walk, walk.pressed, open);
  }
  const owed = walk.pressed?.owedStop;
  if (owed !== open || walk.pressed === undefined) {
    return;
  }
  walk.pressed.owedStop = undefined;
  if (!(isStopPaid(walk, owed) || walk.deciding.has(walk.pressed.uuid))) {
    report(walk, "the work it was pressed in was not stopped", walk.pressed.uuid);
  }
}

function onFirstEnded(walk: SendNowWalk, pressed: Pressed, first: OpenTurn): void {
  pressed.first = undefined;
  if (!isHalted(first)) {
    walk.pressed = undefined;
    report(walk, "a waiting message went ahead of it", pressed.uuid);
  }
}

function onFrame(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "frame" }>): void {
  walk.shown.add(echoedOf(event.line) ?? "");
  const result = resultOf(event.line);
  if (result !== undefined) {
    walk.settled.add(result.uuid ?? "");
    onResult(walk, result);
  }
  const id = answeredIdOf(event.line) ?? "";
  walk.unanswered.delete(id);
  walk.barriers.delete(id);
  onWithdrawalAnswered(walk, id, withdrawnOf(event.line) !== undefined);
  const uuid = walk.asked.get(id);
  const outcome = stringField(recordField(recordField(event.line, "response"), "response"), "outcome");
  if (uuid !== undefined && outcome === "applied") {
    onApplied(walk, uuid);
  } else if (uuid !== undefined && outcome === "too_late") {
    onTooLate(walk, uuid);
  }
}

/** Notes that `event` gives `message`, and in which turn. Whether it opens that turn. */
function noteGiven(
  walk: SendNowWalk,
  event: Extract<TraceEvent, { readonly kind: "prompt" }>,
  message: string,
): boolean {
  const { prompt } = event;
  const messages = [message, ...(event.joined ?? [])];
  walk.carried.set(prompt, message);
  walk.promptLaunch.set(prompt, event.launch);
  walk.promptMessages.set(prompt, messages);
  for (const carried of messages) {
    walk.gives.set(carried, [...(walk.gives.get(carried) ?? []), prompt]);
  }
  walk.given.add(message);
  const turn = turnOf(walk, event, message);
  const isOpening = turn !== walk.open;
  walk.open = turn;
  turn.prompts.add(prompt);
  if (message === turn.opener) {
    turn.refusedOpener = undefined;
  }
  return isOpening;
}

function onPrompt(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  const { message } = event;
  if (message === undefined) {
    return;
  }
  const isOpening = noteGiven(walk, event, message);
  const { pressed } = walk;
  // A message given before and let go of unread waits again too: it went ahead if it opens a turn first.
  if (pressed === undefined || !(isOpening || pressed.waiting.has(message))) {
    return;
  }
  if (message !== pressed.uuid && pressed.canOneGoFirst && isOpening) {
    // A message on its way to `agy` as Send now was pressed may open its turn first, if that turn is stopped.
    pressed.canOneGoFirst = false;
    pressed.waiting.delete(message);
    pressed.first = walk.open;
    return;
  }
  walk.pressed = undefined;
  const { first, owedStop } = pressed;
  if (message !== pressed.uuid || (first !== undefined && !isHalted(first))) {
    report(walk, "a waiting message went ahead of it", pressed.uuid);
    return;
  }
  // A turn whose `agy` was lost owes no stop when it rides into this prompt, joined: `agy` was being opened again to give
  // its unread give-back, and the stop, marked then, turned that away (`promptStop`), so its message runs only here. An
  // opener merely joined behind the moved message, its prompt still running, is no evidence of a stop.
  const isStopOwed =
    owedStop !== undefined && !(isStopPaid(walk, owedStop) || isLostGiveBackReopening(walk, owedStop, event));
  if (isStopOwed) {
    report(walk, "the work it was pressed in was not stopped", message);
  }
}

function onRefused(walk: SendNowWalk, prompt: number): void {
  walk.open?.refused.add(prompt);
  const message = walk.carried.get(prompt);
  if (walk.open !== undefined && message === walk.open.opener) {
    walk.open.refusedOpener = prompt;
    return;
  }
  returnRefused(walk, message, prompt);
}

function returnRefused(walk: SendNowWalk, message: string | undefined, refused: number | undefined): void {
  if (
    message !== undefined &&
    refused !== undefined &&
    (walk.lastPromptOf.get(message) ?? refused) > refused
  ) {
    walk.given.delete(message);
  }
}

function onStop(walk: SendNowWalk): void {
  walk.pressed = undefined;
  if (walk.open !== undefined) {
    walk.open.isStopped = true;
  } else if (walk.agy.isIdle()) {
    // One Desktop asked to withdraw is reached as well, whatever its withdrawal is answered later.
    for (const message of walk.sent.filter((sent) => !walk.given.has(sent))) {
      walk.settled.add(message);
    }
  }
}

function onControl(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "control" }>): void {
  const subtype = stringField(event.request, "subtype");
  const uuid = stringField(event.request, "message_uuid");
  if (subtype === "update_queued_message" && uuid !== undefined) {
    walk.atPress = event.atPress;
    if (event.atPress?.taken !== undefined) {
      // The turn before is over, with no result if it is still open here.
      walk.open = undefined;
    }
    walk.asked.set(event.id, uuid);
    return;
  }
  walk.unanswered.add(event.id);
  noteBarrier(walk.barriers, event, walk.at);
  if (subtype === "interrupt") {
    onStop(walk);
  } else if (subtype === "cancel_async_message" && uuid !== undefined) {
    walk.withdrawing.set(event.id, uuid);
    if (uuid === walk.pressed?.uuid) {
      walk.pressed = undefined;
    }
  }
}

function onHooks(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "hooks" }>): void {
  walk.hooked.add(event.uuid);
  if (event.isDeciding) {
    walk.deciding.add(event.uuid);
  } else {
    walk.deciding.delete(event.uuid);
  }
}

function onAgyEvent(walk: SendNowWalk, event: TraceEvent): void {
  if (event.kind === "cancel" || event.kind === "cancel_idle") {
    onCancel(walk, event.kind === "cancel_idle");
  } else if (event.kind === "prompt_end") {
    walk.endings.set(event.prompt, event.ending);
    if (event.isAtDoor === true) {
      walk.atDoor.add(event.prompt);
    }
    if (event.ending === "refused") {
      onRefused(walk, event.prompt);
    }
  } else if (event.kind === "read") {
    for (const message of walk.promptMessages.get(event.prompt) ?? []) {
      walk.read.add(message);
    }
  } else if (event.kind === "hooks") {
    onHooks(walk, event);
  } else if (event.kind === "opened") {
    walk.isAgyOpen = true;
  } else if (event.kind === "exited" || event.kind === "closed") {
    walk.isAgyOpen = false;
    walk.gone.add(event.launch);
  }
}

function onEvent(walk: SendNowWalk, event: TraceEvent): void {
  walk.at += 1;
  walk.agy.note(event, walk.open !== undefined);
  if (event.kind === "user") {
    walk.sent.push(event.uuid);
    walk.sentAt.set(event.uuid, walk.at);
  } else if (event.kind === "control") {
    onControl(walk, event);
  } else if (event.kind === "frame") {
    onFrame(walk, event);
  } else if (event.kind === "prompt") {
    onPrompt(walk, event);
  } else {
    onAgyEvent(walk, event);
  }
}

/** Each `applied` whose message was not the next given to `agy` or whose turn was not stopped; each `too_late` on the next to run. */
function sendNowViolations(trace: Trace): readonly Violation[] {
  const walk: SendNowWalk = {
    at: 0,
    sentAt: new Map(),
    barriers: new Map(),
    lastPromptOf: lastPromptsOf(trace),
    sent: [],
    given: new Set(),
    carried: new Map(),
    promptLaunch: new Map(),
    promptMessages: new Map(),
    endings: new Map(),
    atDoor: new Set(),
    gone: new Set(),
    gives: new Map(),
    read: new Set(),
    settled: new Set(),
    withdrawing: new Map(),
    unanswered: new Set(),
    isAgyOpen: false,
    hooked: new Set(),
    shown: new Set(),
    open: undefined,
    deciding: new Set(),
    asked: new Map(),
    agy: createAgyActivity(),
    pressed: undefined,
    found: [],
  };
  for (const event of trace) {
    onEvent(walk, event);
  }
  return walk.found;
}

export { sendNowViolations };
