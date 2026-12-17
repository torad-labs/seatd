import { answeredIdOf, resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A Send now answered `applied` takes effect in the turn it was pressed in, stated from the person's side:
 * - a prompt `agy` was running as Desktop was answered is stopped (`session/cancel` reaches that launch, before or
 *   after the press) before `agy` is first given the message Send now moved;
 * - of the messages waiting as Desktop was answered, the one Send now moved is the first `agy` is given.
 * It no longer binds once Desktop changes what it asked (a Stop, a withdrawal, a later Send now answered `applied`), or
 * once the message is answered without reaching `agy`, as one that could not run.
 * A `too_late` answer moves nothing, which the order the messages reach `agy` in already holds.
 */

const INVARIANT: Invariant = "a Send now answered applied takes effect in the turn it was pressed in";

interface Pressed {
  readonly uuid: string;
  /** The messages waiting as Desktop was answered, the moved one among them. */
  readonly waiting: ReadonlySet<string>;
  /** The launch running a prompt as Desktop was answered, until a cancel reaches it. */
  owedStop: number | undefined;
}

interface SendNowWalk {
  readonly sent: string[];
  readonly given: Set<string>;
  /** The prompts each launch runs, by prompt number. */
  readonly running: Map<number, number>;
  /** The prompts running when a cancel reached their launch. */
  readonly cancelled: Set<number>;
  readonly gone: Set<number>;
  /** Send now requests by id, with the message each names. */
  readonly asked: Map<string, string>;
  pressed: Pressed | undefined;
  readonly found: Violation[];
}

function onApplied(walk: SendNowWalk, uuid: string): void {
  const waiting = new Set(walk.sent.filter((message) => !walk.given.has(message)));
  const isStoppable = ([prompt, launch]: readonly [number, number]): boolean =>
    !(walk.gone.has(launch) || walk.cancelled.has(prompt));
  const live = [...walk.running].find(isStoppable);
  walk.pressed = { uuid, waiting, owedStop: live?.[1] };
}

function onFrame(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "frame" }>): void {
  if (walk.pressed !== undefined && resultOf(event.line)?.uuid === walk.pressed.uuid) {
    // Answered without `agy`, as a message that could not run: nothing went ahead of it.
    walk.pressed = undefined;
  }
  const uuid = walk.asked.get(answeredIdOf(event.line) ?? "");
  const outcome = stringField(recordField(recordField(event.line, "response"), "response"), "outcome");
  if (uuid !== undefined && outcome === "applied") {
    onApplied(walk, uuid);
  }
}

function onPrompt(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  walk.running.set(event.prompt, event.launch);
  const { message } = event;
  if (message === undefined || walk.given.has(message)) {
    return;
  }
  walk.given.add(message);
  const { pressed } = walk;
  if (pressed === undefined || !pressed.waiting.has(message)) {
    return;
  }
  walk.pressed = undefined;
  if (message !== pressed.uuid) {
    walk.found.push({
      invariant: INVARIANT,
      subject: "a waiting message went ahead of it",
      about: pressed.uuid,
    });
  } else if (pressed.owedStop !== undefined) {
    walk.found.push({
      invariant: INVARIANT,
      subject: "the work it was pressed in was not stopped",
      about: message,
    });
  }
}

function onControl(walk: SendNowWalk, event: Extract<TraceEvent, { readonly kind: "control" }>): void {
  const subtype = stringField(event.request, "subtype");
  const uuid = stringField(event.request, "message_uuid");
  if (subtype === "update_queued_message" && uuid !== undefined) {
    walk.asked.set(event.id, uuid);
  } else if (subtype === "interrupt" || (subtype === "cancel_async_message" && uuid === walk.pressed?.uuid)) {
    walk.pressed = undefined;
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
  } else if (event.kind === "prompt_end") {
    walk.running.delete(event.prompt);
  } else if (event.kind === "cancel") {
    for (const [prompt, launch] of walk.running) {
      if (launch === event.launch) {
        walk.cancelled.add(prompt);
      }
    }
    if (walk.pressed?.owedStop === event.launch) {
      walk.pressed.owedStop = undefined;
    }
  } else if (event.kind === "exited" || event.kind === "closed") {
    walk.gone.add(event.launch);
  }
}

/** Each Send now answered `applied` whose message was not the next given to `agy`, or given without its stop. */
function sendNowViolations(trace: Trace): readonly Violation[] {
  const walk: SendNowWalk = {
    sent: [],
    given: new Set(),
    running: new Map(),
    cancelled: new Set(),
    gone: new Set(),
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
