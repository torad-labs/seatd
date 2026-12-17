import fc from "fast-check";

/*
 * The generated model of a person's turn on `agy` while commands run in the background: what `agy` does in its last
 * step of calls, drawn, and the order its two channels tell it in, drawn among the orders `agy`'s own loop allows
 * (`agy-reply-law.policy.ts`). A turn may first have a step with one foreground command, done. Its transcript writes
 * the last step, then a result for every call (done for a foreground one, running for one it sent to the background,
 * in words the translator knows or not, or a schedule it set), and only then its reply. Its ACP stream announces each
 * call at any time, the reply's end included, answers a foreground call at any time after announcing it, and may
 * stream a thought at any point. A call `agy` asks leave for runs only once Desktop gave it. Desktop may say a
 * message waits at any point. `_acp-background-turn-run.ts` plays an order through the real translator; what ACP says
 * after the reply it plays as ACP lagging the transcript, its own text of the reply coming after it, since ACP tells
 * all in `agy`'s order, either before the reply's settle wait passes or only once it has and the turn has ended (ACP
 * lagging the transcript by more than the wait). After all of that ACP may say more, of any kind, with nothing more in the transcript: a
 * thought, its reply's text again, a call the transcript never records and that call's end. Then nothing further
 * arrives on either channel, and the turn must have ended within two settle waits, with no turn of `agy`'s own begun.
 *
 * Outside the model: the launch witness (its tests are `acp-turn-background-end.service.integration.test.ts`), a
 * message steered into the turn, Stop, `agy` exiting, and `agy` going on past its reply by itself
 * (`acp-turn-background-late.service.test.ts`).
 */

const CALL_KINDS = ["foreground", "background", "schedule", "unspoken"] as const;
type CallKind = (typeof CALL_KINDS)[number];
/** What ACP may say after all else, with nothing more in the transcript. */
const LATE_LINES = ["thought", "repeat", "unrecorded", "unrecorded_end"] as const;
type LateLine = (typeof LATE_LINES)[number];
const MAX_LATE_LINES = 3;
const MAX_CALLS = 3;
/** Enough ranks to order every event a script can have. */
const RANKS = 16;

type TurnEvent =
  | { readonly kind: "text" | "plan" | "waiting" | "thought" | "reply" }
  | { readonly kind: "announce" | "ask" | "allow" | "result" | "answer"; readonly call: number };

interface TurnScript {
  readonly calls: readonly CallKind[];
  /** `agy` writes text before its calls, in the same step. */
  readonly hasText: boolean;
  /** `agy` asks Desktop's leave for its first foreground call. */
  readonly isAskingLeave: boolean;
  /** Desktop says a message waits, at a drawn point. */
  readonly hasWaiting: boolean;
  /** ACP streams a thought of `agy`'s, at a drawn point. */
  readonly hasThought: boolean;
  /** The turn first has a step of one foreground command, done before the drawn step. */
  readonly hasFirstStep: boolean;
  /**
   * What ACP still says of the turn after the reply comes only once the reply's settle wait passed and the turn ended:
   * it is shown, and its cards answered, inside the person's next turn.
   */
  readonly isLagPastTheEnd: boolean;
  /**
   * `agy` ends its last step with no text while its background work runs, waiting for that work to wake it (as a
   * real `agy` did with a background `sleep`): the reply is empty.
   */
  readonly isReplyEmpty: boolean;
  /** What comes after the reply comes once Desktop saw the turn end, or at once. */
  readonly isEndAwaited: boolean;
  /** What ACP says last, after everything else, with the transcript silent. */
  readonly lateLines: readonly LateLine[];
  /** Where each event falls among those `agy` and Desktop could send next. */
  readonly ranks: readonly number[];
}

const turnScriptArb: fc.Arbitrary<TurnScript> = fc.record({
  calls: fc.array(fc.constantFrom(...CALL_KINDS), { minLength: 1, maxLength: MAX_CALLS }),
  hasText: fc.boolean(),
  isAskingLeave: fc.boolean(),
  hasWaiting: fc.boolean(),
  hasThought: fc.boolean(),
  hasFirstStep: fc.boolean(),
  isLagPastTheEnd: fc.boolean(),
  isReplyEmpty: fc.boolean(),
  isEndAwaited: fc.boolean(),
  lateLines: fc.array(fc.constantFrom(...LATE_LINES), { maxLength: MAX_LATE_LINES }),
  ranks: fc.array(fc.nat(), { minLength: RANKS, maxLength: RANKS }),
});

/** The call `agy` asks leave for: its first foreground one, when the script asks. */
function askedCall(script: TurnScript): number | undefined {
  const at = script.calls.indexOf("foreground");
  if (!script.isAskingLeave || at < 0) {
    return undefined;
  }
  return at;
}

function callEvents(script: TurnScript): TurnEvent[] {
  const events: TurnEvent[] = [];
  for (const [call, kind] of script.calls.entries()) {
    events.push({ kind: "announce", call }, { kind: "result", call });
    if (kind === "foreground") {
      events.push({ kind: "answer", call });
    }
  }
  const asked = askedCall(script);
  if (asked !== undefined) {
    events.push({ kind: "ask", call: asked }, { kind: "allow", call: asked });
  }
  return events;
}

function allEvents(script: TurnScript): TurnEvent[] {
  const events: TurnEvent[] = [{ kind: "plan" }, ...callEvents(script), { kind: "reply" }];
  if (script.hasText) {
    events.unshift({ kind: "text" });
  }
  if (script.hasWaiting) {
    events.push({ kind: "waiting" });
  }
  if (script.hasThought) {
    events.push({ kind: "thought" });
  }
  return events;
}

interface Readiness {
  readonly script: TurnScript;
  readonly done: readonly TurnEvent[];
}

function isDone(done: readonly TurnEvent[], kind: TurnEvent["kind"], call?: number): boolean {
  return done.some(
    (event) => event.kind === kind && (call === undefined || ("call" in event && event.call === call)),
  );
}

function callOf(event: TurnEvent): number {
  if ("call" in event) {
    return event.call;
  }
  return -1;
}

/** Text `agy` writes before its calls is said before anything of the step. */
function isTextSaid({ script, done }: Readiness): boolean {
  return !script.hasText || isDone(done, "text");
}

/** A call `agy` asked leave for runs, and is answered, only once Desktop gave it. */
function isLeftToRun({ script, done }: Readiness, call: number): boolean {
  return askedCall(script) !== call || isDone(done, "allow");
}

/** `agy` replies once every call has its result: its loop writes no step while one runs. */
function isReplyDue(readiness: Readiness): boolean {
  const { script, done } = readiness;
  return script.calls.every((_, call) => isDone(done, "result", call) && isLeftToRun(readiness, call));
}

/** What must have happened before an event of each kind, by `agy`'s loop and by what a channel says only once. */
const READY: Readonly<Record<TurnEvent["kind"], (readiness: Readiness, call: number) => boolean>> = {
  text: (): boolean => true,
  waiting: (): boolean => true,
  thought: (): boolean => true,
  plan: isTextSaid,
  announce: isTextSaid,
  reply: isReplyDue,
  result: (readiness: Readiness, call: number): boolean =>
    isDone(readiness.done, "plan") && isLeftToRun(readiness, call),
  ask: (readiness: Readiness, call: number): boolean => isDone(readiness.done, "announce", call),
  allow: (readiness: Readiness, call: number): boolean => isDone(readiness.done, "ask", call),
  answer: (readiness: Readiness, call: number): boolean =>
    isDone(readiness.done, "announce", call) && isLeftToRun(readiness, call),
};

/**
 * The order the script's ranks give, among the orders its events may come in: of the events that may come next, the
 * one whose own rank is lowest. Each event keeps the rank of its place in the script, so a late rank for an answer
 * puts it after the reply whenever the law lets the reply come first.
 */
function orderOf(script: TurnScript): readonly TurnEvent[] {
  let left = allEvents(script).map((event, at) => ({ event, rank: script.ranks[at % RANKS] ?? 0 }));
  const done: TurnEvent[] = [];
  while (left.length > 0) {
    const ready = left.filter(({ event }) => READY[event.kind]({ script, done }, callOf(event)));
    const [first] = ready.sort((one, other) => one.rank - other.rank);
    if (first === undefined) {
      throw new Error("no event of the script can come next");
    }
    done.push(first.event);
    left = left.filter((entry) => entry !== first);
  }
  return done;
}

export type { CallKind, LateLine, TurnEvent, TurnScript };
export { orderOf, turnScriptArb };
