import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { desktopViewOf, QUIET_INVARIANTS, type QuietViolation } from "./_acp-session-quiet-checks.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * The quiet model's known violations. Issue #86 (CONTRIBUTING.md, known defects): the launcher's
 * `seatd_drain_before_replace`, sent while a turn `agy` began itself is open, is held until that turn ends, and when
 * the session's close or `agy`'s exit ends it, nothing answers the drain. Read from the trace for the one drain the
 * violation is about, from what Desktop was shown: Desktop was shown `agy` at work (`running`, or a card over it)
 * with no person's turn open when the drain came, no turn ended until that turn did, its result (naming no message)
 * is the run's last, and the session's close, or `agy`'s exit with nothing done between, came just before it. The
 * same unanswered drain anywhere else, or any other unanswered request, still fails. And by design, as on main: what
 * `agy` says while a Stop given with no person's turn open cancels the prompt it still holds is not drawn. A test runs
 * each minimal sequence to show the exception still happens.
 */

interface QuietException {
  /** How the exception is named where it is reached: its issue, and where the drain is dropped. */
  readonly name: string;
  readonly invariant: QuietViolation["invariant"];
  readonly subject: string;
  readonly verdict: "defect" | "by design";
  readonly why: string;
  readonly cite: string;
  holdsFor(trace: Trace, about: string | undefined): boolean;
  readonly minimal: readonly QuietOp[];
}

/** What Desktop shows while a turn is open: `running`, or a card over it. */
const SHOWN_AT_WORK: ReadonlySet<string> = new Set(["running", "requires_action"]);

/** What Desktop or `agy` does that could end a turn `agy` began itself, or run the actions that answer a drain. */
const ACTS: ReadonlySet<string> = new Set(["user", "control", "card_answer", "said", "ask", "prompt"]);

/** Where each result frame sits, with the message it names (`null` for a turn `agy` began itself). */
function resultsOf(trace: Trace): readonly { readonly at: number; readonly uuid: string | null }[] {
  const results: { readonly at: number; readonly uuid: string | null }[] = [];
  for (const [at, event] of trace.entries()) {
    if (event.kind === "frame") {
      const result = resultOf(event.line);
      if (result !== undefined) {
        results.push({ at, uuid: result.uuid });
      }
    }
  }
  return results;
}

/**
 * Where the turns `agy` began itself that held drain `id` ended: the drain came while Desktop was shown such a turn
 * running, and every result after it names no message (one turn of `agy`'s own may hand over to the next, as when ACP
 * speaks in a turn the transcript opened), the last being the run's last. Undefined when it is not so.
 */
function heldUntil(trace: Trace, id: string | undefined): number | undefined {
  const sentAt = trace.findIndex(
    (event) =>
      event.kind === "control" &&
      event.id === id &&
      stringField(event.request, "subtype") === TRANSLATOR_DRAIN,
  );
  if (sentAt < 0) {
    return undefined;
  }
  const view = desktopViewOf(trace, sentAt);
  // A card `agy` asked shows over the turn: Desktop then shows `requires_action` while the turn runs beneath it.
  const isSelfTurnShown = SHOWN_AT_WORK.has(view.told ?? "idle") && view.personTurn === undefined;
  const after = resultsOf(trace).filter((result) => result.at > sentAt);
  const ending = after.at(-1);
  if (!isSelfTurnShown || ending === undefined || after.some((result) => result.uuid !== null)) {
    return undefined;
  }
  return ending.at;
}

/** Drain `id` was held by a turn `agy` began itself, which the session's close ended. */
function isDrainHeldAtQuietClose(trace: Trace, id: string | undefined): boolean {
  const endedAt = heldUntil(trace, id);
  const closedAt = trace.findIndex((event) => event.kind === "input_closed");
  return endedAt !== undefined && closedAt >= 0 && closedAt < endedAt;
}

/** Drain `id` was held by a turn `agy` began itself, which `agy`'s exit ended with nothing done between. */
function isDrainHeldAtQuietExit(trace: Trace, id: string | undefined): boolean {
  const endedAt = heldUntil(trace, id);
  if (endedAt === undefined) {
    return false;
  }
  const exitAt = trace.slice(0, endedAt).findLastIndex((event) => event.kind === "exited");
  const isQuietBetween = !trace.slice(exitAt, endedAt).some((event) => ACTS.has(event.kind));
  const closedAt = trace.findIndex((event) => event.kind === "input_closed");
  return exitAt >= 0 && isQuietBetween && (closedAt < 0 || closedAt > exitAt);
}

/**
 * Text `about` was said, at one of the places it was said (a few words make every text), after a Stop given with no
 * person's turn open, and before `agy` answered the prompt it cancelled: the Stop cancelled the prompt `agy` held
 * after its reply, and the cancel was still in flight.
 */
function isSaidWhileStopCancels(trace: Trace, about: string | undefined): boolean {
  return trace.some((event, at) => event.kind === "said" && event.text === about && isCancelledAt(trace, at));
}

/** The text said at `saidAt` came after a Stop with no person's turn open, before `agy` answered the prompt it cancelled. */
function isCancelledAt(trace: Trace, saidAt: number): boolean {
  const stopAt = trace
    .slice(0, saidAt)
    .findLastIndex(
      (event) => event.kind === "control" && stringField(event.request, "subtype") === "interrupt",
    );
  if (stopAt < 0 || desktopViewOf(trace, stopAt).personTurn !== undefined) {
    return false;
  }
  // The Stop cancels the newest prompt `agy` was given: until that one is answered, the cancel is in flight.
  const given = trace.slice(0, stopAt).findLast((event) => event.kind === "prompt");
  const cancelled = given?.kind === "prompt" && given.prompt;
  return !trace
    .slice(stopAt, saidAt)
    .some((event) => event.kind === "prompt_end" && event.prompt === cancelled);
}

const QUIET_EXCEPTIONS: readonly QuietException[] = [
  {
    name: "#86, a drain held by a turn agy began itself, at close",
    invariant: QUIET_INVARIANTS.answered,
    subject: TRANSLATOR_DRAIN,
    verdict: "defect",
    why:
      "A drain is held while a turn agy began itself is open (createActionDrain answers drains only when none is). " +
      "When Desktop's input closes with such a turn open, closeAcpSession ends the turn but never answers or " +
      "refuses the held drain; nor does a turn that hands over to the next one agy begins (closeSelfTurn with " +
      "shouldKick false). #86.",
    cite: "createActionDrain, answerDrains, closeAcpSession",
    holdsFor: isDrainHeldAtQuietClose,
    minimal: [
      { kind: "update", update: "agent_message_chunk" },
      { kind: "drain", canInterrupt: false },
    ],
  },
  {
    name: "#86, a drain held by a turn agy began itself, when agy exits",
    invariant: QUIET_INVARIANTS.answered,
    subject: TRANSLATOR_DRAIN,
    verdict: "defect",
    why:
      "The same held drain, when agy exits during a turn it began itself: the turn ends without the action runner " +
      "running again (closeSelfTurn with shouldKick false), so nothing answers the drain. #86.",
    cite: "detachDeadAcpSession, detachLiveWakeup, closeSelfTurn, answerDrains",
    holdsFor: isDrainHeldAtQuietExit,
    minimal: [
      { kind: "update", update: "agent_message_chunk" },
      { kind: "drain", canInterrupt: false },
      { kind: "exit", isPromptFirst: false },
    ],
  },
  {
    name: "what agy says while a Stop cancels the prompt it holds",
    invariant: QUIET_INVARIANTS.text,
    subject: "a text Desktop never saw",
    verdict: "by design",
    why:
      "A Stop with no person's turn open cancels the prompt agy still holds after its reply; until agy answers the " +
      "cancel, what it says is not drawn, as on main: the person asked it to stop. A real agy answers at once; the " +
      "model's agy may never answer.",
    cite: "handleUnsolicitedAcpUpdate (steer.cancellingPrompt), interruptAcpTurn",
    holdsFor: isSaidWhileStopCancels,
    minimal: [
      { kind: "user" },
      { kind: "read" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "reply" },
      { kind: "quiet" },
      { kind: "interrupt" },
      { kind: "update", update: "agent_message_chunk" },
    ],
  },
];

/** The exception that excuses `violation` in this run, if one does. */
function exceptionFor(violation: QuietViolation, trace: Trace): QuietException | undefined {
  return QUIET_EXCEPTIONS.find(
    (exception) =>
      exception.invariant === violation.invariant &&
      exception.subject === violation.subject &&
      exception.holdsFor(trace, violation.about),
  );
}

export type { QuietException };
export { exceptionFor, QUIET_EXCEPTIONS };
