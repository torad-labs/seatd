import { answeredIdOf, echoedOf, resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A Send now answered `applied` takes effect in the turn it was pressed in, stated from the person's side, as the
 * Send now table promises it (`acp-send-now.policy.ts`):
 * - the Desktop turn open as Desktop was answered, unless a Stop already reached it, is stopped: a `session/cancel`
 *   reaches `agy` while it is open, or its result says it was stopped, or `agy` took no prompt in it at all (it
 *   refused each at the door), so no work ran to stop. Followed by the turn, not by the `agy` holding it, so a turn
 *   whose `agy` was lost and is being opened again to be given its prompt owes the stop too. One exception, the
 *   table's `next-stop-when-admitted`: while the moved message's UserPromptSubmit hooks are still deciding, the turn
 *   may end on its own first (`hooks` events; the generated model runs no hooks, so it records none);
 * - of the messages waiting as Desktop was answered, the one Send now moved is the first `agy` is given. A message
 *   `agy` refused at the door and given again later waits again until then; one never given again is the outcome
 *   rule's (`_acp-session-outcome-checks.ts`: given again, or its turn says it failed), not a message waiting to run.
 *   The message that opened the open turn stays taken while that turn is open, refused or not: the turn gives it
 *   again itself, as to an `agy` opened in place of a lost one; only once the turn ends without that does it wait.
 *   Pressed with no turn open, one message already on its way to `agy` may open a turn first, if that turn is
 *   stopped, or `agy` took nothing in it: the table counts that message's turn as work about to run.
 * It no longer binds once Desktop changes what it asked (a Stop, a withdrawal, a later Send now answered `applied`), or
 * once the message is answered without reaching `agy`, as one that could not run.
 * A `too_late` answer moves nothing, which the order the messages reach `agy` in already holds; it is the wrong answer
 * on the message that is the next to run, waiting for no message before it, while a turn is open or while `agy` is open
 * with no request unanswered, so nothing can have taken it: there, nothing stood in the way of `applied`. A message
 * given to `agy` that Desktop was not yet shown as taken in (its echo, at `agy`'s read) is still before it: `agy` has
 * not read it, and a Stop for the message sent now makes it the next turn (`settleSteersAtTurnEnd`). A message
 * whose hooks were heard from is left out, since they may hold it behind a change (the generated model runs none).
 */

const INVARIANT: Invariant = "a Send now answered applied takes effect in the turn it was pressed in";

interface OpenTurn {
  readonly opener: string;
  isStopped: boolean;
  /** The prompt of the opening message `agy` refused at the door, until the turn gives it again. */
  refusedOpener: number | undefined;
  /** The prompts `agy` was given in the turn, and those it refused at the door. */
  readonly prompts: Set<number>;
  readonly refused: Set<number>;
}

interface Pressed {
  readonly uuid: string;
  /** The messages waiting as Desktop was answered, the moved one among them. */
  readonly waiting: Set<string>;
  /** The turn owed a stop, until it is stopped. */
  owedStop: OpenTurn | undefined;
  /** Pressed with no turn open: one message already on its way to `agy` may open a turn first, if it is stopped. */
  canOneGoFirst: boolean;
  /** The turn of the message that went first, until it ends. */
  first: OpenTurn | undefined;
}

interface SendNowWalk {
  /** The last prompt that carried each message, over the whole run. */
  readonly lastPromptOf: ReadonlyMap<string, number>;
  readonly sent: string[];
  readonly given: Set<string>;
  /** The message each prompt carried. */
  readonly carried: Map<number, string>;
  /** Messages that will not run as sent: answered, withdrawn, or waiting when a Stop came with no turn open. */
  readonly settled: Set<string>;
  /** Requests Desktop sent that are not answered yet, Send now's own left out. */
  readonly unanswered: Set<string>;
  isAgyOpen: boolean;
  /** Messages whose UserPromptSubmit hooks were heard from. */
  readonly hooked: Set<string>;
  /** Messages Desktop was shown as taken in: their echo, the `isReplay` user line. */
  readonly shown: Set<string>;
  open: OpenTurn | undefined;
  /** Messages whose UserPromptSubmit hooks are deciding. */
  readonly deciding: Set<string>;
  /** Send now requests by id, with the message each names. */
  readonly asked: Map<string, string>;
  pressed: Pressed | undefined;
  readonly found: Violation[];
}

function report(walk: SendNowWalk, subject: string, about: string): void {
  walk.found.push({ invariant: INVARIANT, subject, about });
}

function onApplied(walk: SendNowWalk, uuid: string): void {
  const waiting = new Set(walk.sent.filter((message) => !walk.given.has(message)));
  let owedStop: OpenTurn | undefined;
  if (walk.open !== undefined && !walk.open.isStopped) {
    owedStop = walk.open;
  }
  walk.pressed = { uuid, waiting, owedStop, canOneGoFirst: walk.open === undefined, first: undefined };
}

/** `agy` took no prompt in `turn`: it refused each at the door, so no work ran that a stop could end. */
function isNothingTaken(turn: OpenTurn): boolean {
  return turn.prompts.size > 0 && [...turn.prompts].every((prompt) => turn.refused.has(prompt));
}

function isWaiting(walk: SendNowWalk, message: string): boolean {
  return !(walk.given.has(message) || walk.settled.has(message));
}

/** A `too_late` on the next message to run, which nothing can have taken (see the header). */
function onTooLate(walk: SendNowWalk, uuid: string): void {
  const isAhead = (message: string): boolean =>
    !(walk.shown.has(message) || walk.settled.has(message) || message === walk.open?.opener);
  const isNext = isWaiting(walk, uuid) && walk.sent.find(isAhead) === uuid;
  const canBeTaken = walk.open === undefined && (!walk.isAgyOpen || walk.unanswered.size > 0);
  if (isNext && !canBeTaken && !walk.hooked.has(uuid)) {
    report(walk, "it was answered too late while it was the next message to run", uuid);
  }
}

/** The open turn's result: it ends the turn, and settles a stop owed to it. */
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
    onFirstEnded(walk, walk.pressed, isStopped || isNothingTaken(open));
  }
  const owed = walk.pressed?.owedStop;
  if (owed !== open || walk.pressed === undefined) {
    return;
  }
  walk.pressed.owedStop = undefined;
  if (!(isStopped || isNothingTaken(owed) || walk.deciding.has(walk.pressed.uuid))) {
    report(walk, "the work it was pressed in was not stopped", walk.pressed.uuid);
  }
}

/** The turn of the message that went first ended: stopped, the moved message is still owed the next turn. */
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
  const uuid = walk.asked.get(id);
  const outcome = stringField(recordField(recordField(event.line, "response"), "response"), "outcome");
  if (uuid !== undefined && outcome === "applied") {
    onApplied(walk, uuid);
  } else if (uuid !== undefined && outcome === "too_late") {
    onTooLate(walk, uuid);
  }
}

function onPrompt(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  const { message } = event;
  if (message === undefined) {
    return;
  }
  walk.carried.set(event.prompt, message);
  const isOpening = walk.open === undefined;
  walk.open ??= {
    opener: message,
    isStopped: false,
    refusedOpener: undefined,
    prompts: new Set(),
    refused: new Set(),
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

/** `agy` refused a prompt at the door: its message waits again, if a later prompt gives it again (see the header). */
function onRefused(walk: SendNowWalk, prompt: number): void {
  walk.open?.refused.add(prompt);
  const message = walk.carried.get(prompt);
  if (walk.open !== undefined && message === walk.open.opener) {
    walk.open.refusedOpener = prompt;
    return;
  }
  returnRefused(walk, message, prompt);
}

/** A message whose prompt `refused` was turned away waits again, if a later prompt gives it again. */
function returnRefused(walk: SendNowWalk, message: string | undefined, refused: number | undefined): void {
  if (
    message !== undefined &&
    refused !== undefined &&
    (walk.lastPromptOf.get(message) ?? refused) > refused
  ) {
    walk.given.delete(message);
  }
}

function lastPromptsOf(trace: Trace): ReadonlyMap<string, number> {
  const last = new Map<string, number>();
  for (const event of trace) {
    if (event.kind === "prompt" && event.message !== undefined) {
      last.set(event.message, event.prompt);
    }
  }
  return last;
}

/** A Stop ends the open turn; with none open it reaches every message waiting. */
function onStop(walk: SendNowWalk): void {
  walk.pressed = undefined;
  if (walk.open !== undefined) {
    walk.open.isStopped = true;
    return;
  }
  for (const message of walk.sent.filter((sent) => isWaiting(walk, sent))) {
    walk.settled.add(message);
  }
}

function onControl(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "control" }>): void {
  const subtype = stringField(event.request, "subtype");
  const uuid = stringField(event.request, "message_uuid");
  if (subtype === "update_queued_message" && uuid !== undefined) {
    walk.asked.set(event.id, uuid);
    return;
  }
  walk.unanswered.add(event.id);
  if (subtype === "interrupt") {
    onStop(walk);
  } else if (subtype === "cancel_async_message" && uuid !== undefined) {
    walk.settled.add(uuid);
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

function onEvent(walk: SendNowWalk, event: TraceEvent): void {
  if (event.kind === "user") {
    walk.sent.push(event.uuid);
  } else if (event.kind === "control") {
    onControl(walk, event);
  } else if (event.kind === "frame") {
    onFrame(walk, event);
  } else if (event.kind === "prompt") {
    onPrompt(walk, event);
  } else if (event.kind === "cancel" && walk.open !== undefined) {
    walk.open.isStopped = true;
  } else if (event.kind === "prompt_end" && event.ending === "refused") {
    onRefused(walk, event.prompt);
  } else if (event.kind === "hooks") {
    onHooks(walk, event);
  } else if (event.kind === "opened") {
    walk.isAgyOpen = true;
  } else if (event.kind === "exited" || event.kind === "closed") {
    walk.isAgyOpen = false;
  }
}

/**
 * Each Send now answered `applied` whose message was not the next given to `agy` or whose turn was not stopped, and
 * each answered `too_late` on the next message to run.
 */
function sendNowViolations(trace: Trace): readonly Violation[] {
  const walk: SendNowWalk = {
    lastPromptOf: lastPromptsOf(trace),
    sent: [],
    given: new Set(),
    carried: new Map(),
    settled: new Set(),
    unanswered: new Set(),
    isAgyOpen: false,
    hooked: new Set(),
    shown: new Set(),
    open: undefined,
    deciding: new Set(),
    asked: new Map(),
    pressed: undefined,
    found: [],
  };
  for (const event of trace) {
    onEvent(walk, event);
  }
  return walk.found;
}

export { sendNowViolations };
