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
  isOverAtPress,
  type OpenTurn,
  onApplied,
  onTooLate,
  onWithdrawalAnswered,
  precedesChange,
  report,
  type SendNowWalk,
  turnOf,
} from "./_acp-session-send-now-state.ts";
import { createAgyActivity } from "./_acp-session-stop-checks.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A Send now answered `applied` takes effect in the turn it was pressed in, stated from the person's side, as the
 * Send now table promises it (`acp-send-now.policy.ts`):
 * - the Desktop turn open as Desktop was answered, unless a Stop already reached it, is stopped: a stop
 *   reaches `agy` while it is open, or its result says it was stopped. Followed by the turn, not by the `agy` holding
 *   it, so a turn whose `agy` was lost and is being opened again to be given its prompt owes the stop too
 *   (`isReopening`). One exception, the table's `next-stop-when-admitted`: while the moved message's UserPromptSubmit
 *   hooks are still deciding, the turn may end on its own first (`hooks` events; the generated model runs no hooks, so
 *   it records none);
 * - of the messages waiting as Desktop was answered, the one Send now moved is the first `agy` is given, and none `agy`
 *   had let go of unread opens a turn ahead of it. A message of a turn `agy` failed or was lost in, given again later,
 *   waits again until then; one never given again answers to the outcome rule, not to a waiting one. A steer shown
 *   whose turn then failed, not read, waits again in the queue in the order sent, so a `too_late` behind it was right
 *   only if a change still waiting its turn at the press (of mode, model or effort, not yet sent to `agy`:
 *   `_acp-session-send-now-barriers.ts`) waits between them, which the moved message may not pass: else it went ahead
 *   of the steer. The message that opened the open turn stays taken while that turn is open, refused or not, and so do
 *   those joined to it: the turn gives them again itself; only once the turn ends without that do they wait.
 *   One message the runner had taken for `agy` already (`atPress.taken`) may open a turn first, if that turn is
 *   stopped: the table counts that message's turn as work about to run.
 * A turn is open until its result. One that ends with none is over once its message goes again with the next turn
 * (`isTurnGivenBack`), once the queue a press finds shows it (`isOverAtPress`), or once its message is withdrawn. One
 * `agy` cancelled on its own, whose message then opens the next, is followed as one turn.
 * An `applied` no longer binds once Desktop changes what it asked (a Stop, a withdrawal, a later Send now answered
 * `applied`), or once the message is answered without reaching `agy`, as one that could not run.
 * A `too_late` answer moves nothing, which the order the messages reach `agy` in already holds; it is the wrong answer
 * on the message that is the next to run, waiting for no message before it, where nothing can have taken it: there,
 * nothing stood in the way of `applied`. The queue recorded at the press shows that; without one, a turn is open, or
 * `agy` is with no request unanswered. A message given to `agy` whose echo Desktop has not been shown yet is still
 * before it: `agy` has not read it, and a Stop for the message sent now makes it the next turn
 * (`settleSteersAtTurnEnd`). A message whose hooks were heard from is left out, since they may hold it behind a change.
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
  returnRefused(walk, open.refusedOpener);
  open.isStopped ||= result.isStopped;
  if (pressed?.owedStop === open) {
    // The turn went on, to a result that says whether it was stopped.
    pressed.isStopUnseen = false;
  }
  onTurnOver(walk, open);
}

/**
 * `open` is over: by its result, as a press finds it (`isOverAtPress`), or with its message withdrawn. The Send now
 * pressed before is judged on it: whether it could go first, or was stopped as it owed.
 */
function onTurnOver(walk: SendNowWalk, open: OpenTurn): void {
  walk.open = undefined;
  const { pressed } = walk;
  if (pressed?.first === open) {
    pressed.first = undefined;
    if (!open.isStopped) {
      walk.pressed = undefined;
      report(walk, "a waiting message went ahead of it", pressed.uuid);
    }
  } else if (pressed?.owedStop === open) {
    pressed.owedStop = undefined;
    if (!(pressed.isStopUnseen || open.isStopped || walk.deciding.has(pressed.uuid))) {
      report(walk, "the work it was pressed in was not stopped", pressed.uuid);
    }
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
  const withdrawn = onWithdrawalAnswered(walk, id, withdrawnOf(event.line) !== undefined);
  if (walk.open !== undefined && walk.open.opener === withdrawn) {
    // It waited in the queue again.
    onTurnOver(walk, walk.open);
  }
  const uuid = walk.asked.get(id);
  const outcome = stringField(recordField(recordField(event.line, "response"), "response"), "outcome");
  if (uuid !== undefined && outcome === "applied") {
    onApplied(walk, uuid);
  } else if (uuid !== undefined && outcome === "too_late") {
    onTooLate(walk, uuid);
  }
}

/**
 * Notes that `event` gives `message`, and those joined to it, and in which turn. Whether it opens that turn.
 */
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
    walk.given.add(carried);
  }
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
  if (pressed !== undefined && walk.open === pressed.owedStop) {
    pressed.isStopUnseen = false;
  }
  // A message given before and let go of unread waits again too: it went ahead if it opens a turn first.
  if (pressed === undefined || !(isOpening || pressed.waiting.has(message))) {
    return;
  }
  if (precedesChange(pressed, walk.open, message)) {
    // Keep these messages under their original settings. Still check the owed interrupt and all later messages.
    pressed.waiting.delete(message);
    return;
  }
  if (message !== pressed.uuid && message === pressed.taken && isOpening) {
    // A message on its way to `agy` as Send now was pressed may open its turn first, if that turn is stopped.
    pressed.taken = undefined;
    pressed.waiting.delete(message);
    pressed.first = walk.open;
    return;
  }
  walk.pressed = undefined;
  const { first, owedStop, isStopUnseen } = pressed;
  if (message !== pressed.uuid || (first !== undefined && !first.isStopped)) {
    report(walk, "a waiting message went ahead of it", pressed.uuid);
    return;
  }
  if (owedStop !== undefined && !(isStopUnseen || owedStop.isStopped)) {
    report(walk, "the work it was pressed in was not stopped", message);
  }
}

function onRefused(walk: SendNowWalk, prompt: number): void {
  if (walk.open !== undefined && walk.carried.get(prompt) === walk.open.opener) {
    walk.open.refusedOpener = prompt;
    return;
  }
  returnRefused(walk, prompt);
}

/** What `refused` carried waits again, but for what is never given once more. */
function returnRefused(walk: SendNowWalk, refused: number | undefined): void {
  if (refused === undefined) {
    return;
  }
  for (const message of walk.promptMessages.get(refused) ?? []) {
    if ((walk.lastPromptOf.get(message) ?? refused) > refused) {
      walk.given.delete(message);
    }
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
    if (walk.open !== undefined && isOverAtPress(walk.open, event.atPress)) {
      onTurnOver(walk, walk.open);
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
  if (event.kind === "cancel" && walk.open !== undefined) {
    walk.open.isStopped = true;
  } else if (event.kind === "prompt_end") {
    if (event.isUngiven === true) {
      walk.ungiven.add(event.prompt);
    }
    if (event.ending === "refused" || event.ending === "ended") {
      onRefused(walk, event.prompt);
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
    promptMessages: new Map(),
    promptLaunch: new Map(),
    gone: new Set(),
    gives: new Map(),
    ungiven: new Set(),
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
