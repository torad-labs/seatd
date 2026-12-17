import type { Trace } from "./_acp-model-trace.ts";
import { desktopViewOf, QUIET_INVARIANTS, type QuietViolation } from "./_acp-session-quiet-checks.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * The quiet model's known violations, judged and excused here only so the model can keep checking everything else.
 * By design, as on main: what `agy` says while a Stop given with no person's turn open cancels the prompt it still
 * holds is not drawn. A test runs each minimal sequence to show the exception still happens. The launcher's drain held
 * by a turn `agy` began itself (#86) is answered when `agy` exits or the session closes
 * (`acp-drain-after-exit.service.test.ts`), so it is no longer excused.
 */

interface QuietException {
  /** How the exception is named where it is reached. */
  readonly name: string;
  readonly invariant: QuietViolation["invariant"];
  readonly subject: string;
  readonly verdict: "defect" | "by design";
  readonly why: string;
  readonly cite: string;
  holdsFor(trace: Trace, about: string | undefined): boolean;
  readonly minimal: readonly QuietOp[];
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
