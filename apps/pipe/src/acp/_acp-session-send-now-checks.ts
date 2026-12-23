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
  isLostGiveBackReopening,
  onApplied,
  onTooLate,
  onWithdrawalAnswered,
  type Pressed,
  report,
  type SendNowWalk,
} from "./_acp-session-send-now-state.ts";
import { createAgyActivity } from "./_acp-session-stop-checks.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A Send now answered `applied` takes effect in the turn it was pressed in, stated from the person's side, as the
 * Send now table promises it (`acp-send-now.policy.ts`):
 * - the Desktop turn open as Desktop was answered, unless a Stop already reached it, is stopped: a stop
 *   reaches `agy` while it is open, or its result says it was stopped. Followed by the turn, not by the `agy` holding
 *   it, so a turn
 *   whose `agy` was lost and is being opened again to be given its prompt owes the stop too, unless no `agy` opens
 *   and it ends with nothing given since the press. One exception, the
 *   table's `next-stop-when-admitted`: while the moved message's UserPromptSubmit hooks are still deciding, the turn
 *   may end on its own first (`hooks` events; the generated model runs no hooks, so it records none);
 * - of the messages waiting as Desktop was answered, the one Send now moved is the first `agy` is given. A message
 *   of a turn `agy` failed or was lost in, given again later, waits again until then; one never given again answers to
 *   the outcome rule, not to a waiting one. A steer shown whose turn then failed, not read, waits again in the queue
 *   in the order sent, so a `too_late` behind it was right only if a change still waiting its turn at the press (of
 *   mode, model or effort, not yet sent to `agy`: `_acp-session-send-now-barriers.ts`) waits between them, which the
 *   moved message may not pass: else it went ahead of the steer. The message that opened the open turn stays taken
 *   while that turn is open, refused or not: the turn gives it again itself; only once the turn ends without that
 *   does it wait. Pressed with no turn open, one message already on its way to `agy` may open a turn first, if that
 *   turn is stopped: the table counts that message's turn as work about to run.
 * It no longer binds once Desktop changes what it asked (a Stop, a withdrawal, a later Send now answered `applied`), or
 * once the message is answered without reaching `agy`, as one that could not run.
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
      for (const message of [event.message, ...(event.joined ?? [])]) {
        last.set(message, event.prompt);
      }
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
  const isStopped = result.isStopped || open.isStopped;
  if (walk.pressed?.first === open) {
    onFirstEnded(walk, walk.pressed, isStopped);
  }
  const owed = walk.pressed?.owedStop;
  if (owed !== open || walk.pressed === undefined) {
    return;
  }
  walk.pressed.owedStop = undefined;
  const hasNothingRun = walk.pressed.lostPrompts === open.prompts.size;
  if (!(isStopped || hasNothingRun || walk.deciding.has(walk.pressed.uuid))) {
    report(walk, "the work it was pressed in was not stopped", walk.pressed.uuid);
  }
}

function onFirstEnded(walk: SendNowWalk, pressed: Pressed, isStopped: boolean): void {
  pressed.first = undefined;
  if (!isStopped) {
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

/** What a prompt carries is given with it: the message it opens with, and those joined to it. */
function notePrompt(
  walk: SendNowWalk,
  event: Extract<TraceEvent, { readonly kind: "prompt" }>,
  message: string,
): void {
  const joined = event.joined ?? [];
  walk.carried.set(event.prompt, message);
  walk.promptLaunch.set(event.prompt, event.launch);
  walk.promptMessages.set(event.prompt, [message, ...joined]);
  walk.gives.set(message, [...(walk.gives.get(message) ?? []), event.prompt]);
  for (const other of joined) {
    walk.given.add(other);
  }
}

function onPrompt(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  const { message } = event;
  if (message === undefined) {
    return;
  }
  notePrompt(walk, event, message);
  const isOpening = walk.open === undefined;
  walk.open ??= {
    opener: message,
    isStopped: false,
    refusedOpener: undefined,
    prompts: new Set(),
  };
  walk.open.prompts.add(event.prompt);
  if (message === walk.open.opener) {
    walk.open.refusedOpener = undefined;
  }
  if (walk.given.has(message)) {
    return;
  }
  walk.given.add(message);
  const { pressed } = walk;
  if (pressed === undefined || !pressed.waiting.has(message)) {
    return;
  }
  // The turn the Send now was pressed in rode into this prompt joined behind it when the `agy` that lost it was
  // opened again to give its unread give-back: the reopening was turned away the moment the stop was marked
  // (`promptStop`), so the message runs only here, once, and no work it owed ran a second time. An opener merely
  // joined behind the moved message, with its prompt still running, is no evidence of a stop.
  const { owedStop } = pressed;
  if (
    owedStop !== undefined &&
    !owedStop.isStopped &&
    message === pressed.uuid &&
    isLostGiveBackReopening(walk, owedStop, event)
  ) {
    owedStop.isStopped = true;
  }
  if (message !== pressed.uuid && pressed.canOneGoFirst && isOpening) {
    // A message on its way to `agy` as Send now was pressed may open its turn first, if that turn is stopped.
    pressed.canOneGoFirst = false;
    pressed.waiting.delete(message);
    pressed.first = walk.open;
    return;
  }
  walk.pressed = undefined;
  if (message !== pressed.uuid || pressed.first !== undefined) {
    report(walk, "a waiting message went ahead of it", pressed.uuid);
  } else if (pressed.owedStop !== undefined && !pressed.owedStop.isStopped) {
    report(walk, "the work it was pressed in was not stopped", message);
  }
}

function onRefused(walk: SendNowWalk, prompt: number): void {
  const [message, ...joined] = walk.promptMessages.get(prompt) ?? [];
  for (const other of joined) {
    returnRefused(walk, other, prompt);
  }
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
  if (event.kind === "cancel" && walk.open !== undefined) {
    walk.open.isStopped = true;
  } else if (event.kind === "prompt_end") {
    walk.endings.set(event.prompt, event.ending);
    if (event.ending === "refused" || event.ending === "ended") {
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

/**
 * Each `applied` whose message was not the next given to `agy` or whose turn was not stopped; each `too_late` on the
 * next to run.
 */
function sendNowViolations(trace: Trace): readonly Violation[] {
  const walk: SendNowWalk = {
    at: 0,
    barriers: new Map(),
    lastPromptOf: lastPromptsOf(trace),
    sent: [],
    given: new Set(),
    carried: new Map(),
    promptLaunch: new Map(),
    promptMessages: new Map(),
    endings: new Map(),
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
