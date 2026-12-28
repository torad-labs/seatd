import { closeAndSettle } from "./_acp-model-close.ts";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { settle } from "./_acp-model-world.ts";
import { CONFIG_EXCEPTIONS, type Exception } from "./_acp-session-config-exceptions.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { applyOp, startModelRun } from "./_acp-session-model.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { isGivenBackSpent, isSentNowAhead } from "./_acp-session-model-conditions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { AcpSessionDeps } from "./acp.types.ts";

/*
 * Runs one sequence of operations through the session and names the violations it shows, and the violations known
 * and judged. An exception excuses its violation only for the request or message the violation is about, in the
 * state its condition names (`_acp-session-model-conditions.ts`); the same violation about anything else still fails.
 * Its verdict is `intended` with the reason the code or the protocol gives, or `defect`: a known fault with its issue,
 * excused here only so the model can keep checking everything else.
 */

const EXCEPTIONS: readonly Exception[] = [
  {
    invariant: "messages first reach agy in the order Desktop sent them",
    subject: "a message overtook one sent before it",
    verdict: "intended",
    why:
      "Desktop's Send now on a waiting message (update_queued_message, priority now) asks for that message to go " +
      'first. It is queued as a message sent at priority "now" is: ahead of the messages still waiting, never past ' +
      "a mode change it waits for or a message a Stop reached, and the work agy is doing is stopped for it. A line " +
      'Desktop sends at priority "now" goes ahead the same way.',
    cite: "sendNow, enqueuePriorityNow, sendNowBarrierOf",
    holdsFor: isSentNowAhead,
    minimal: [
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "user" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
    ],
  },
  {
    invariant: "each Desktop turn ends with one result, naming the message that opened it",
    subject: "a result naming a message that opened no turn",
    verdict: "intended",
    why:
      "A message given back to agy, which the same agy lets go of unread again with nothing read since, is not given " +
      "a third time: it is answered with its own result, where it would otherwise go back to the queue with none. " +
      "The person is shown it with a line saying agy showed no read of it, so that result says only that it ended. " +
      "Given at every further Stop or failure, it would run once more each time.",
    cite: "unreadAtEnd, givenBack",
    holdsFor: isGivenBackSpent,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    invariant: "Desktop is told a message could not run only when agy could not start",
    subject: "an error result for a message agy did not hold, though agy never failed to start",
    verdict: "intended",
    why:
      "A message given back to agy as a turn's own, whose prompt the same agy then fails with nothing read since, " +
      "is not given a third time: the turn ends with the failure's result, which names it though Desktop was " +
      "shown it only then, with the line saying agy showed no read of it. It would otherwise go back to the " +
      "queue, and given at every further failure, it would run once more each time.",
    cite: "unreadAtEnd, givenBack",
    holdsFor: isGivenBackSpent,
    // The turn's own message, given again to the `agy` opened after an exit and stopped there by a Send now.
    flags: { model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL, effort: undefined },
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit" },
      { kind: "user" },
      { kind: "user", priority: "later" },
      { kind: "finish", end: "cancelled" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "end_turn" },
      { kind: "send_now", pick: 3 },
    ],
  },
  ...CONFIG_EXCEPTIONS,
];

function nameOf(violation: Pick<Violation, "invariant" | "subject">): string {
  return `${violation.invariant}: ${violation.subject}`;
}

/** A violation's name with what it is about, so two about different requests or messages stay two. */
function fullNameOf(violation: Violation): string {
  return `${nameOf(violation)} (${violation.about ?? "-"})`;
}

/**
 * Every violation over `ops`, once each, after every operation and at the end, with the run's trace; `sendNowRows`, when
 * given, are the rows the session decides Send now by.
 */
async function runModel(
  ops: readonly ModelOp[],
  flags?: Exception["flags"],
  sendNowRows?: AcpSessionDeps["sendNowRows"],
): Promise<{ readonly violations: readonly Violation[]; readonly trace: Trace }> {
  const run = startModelRun(flags, { sendNowRows });
  const seen = new Map<string, Violation>();
  const note = (found: readonly Violation[]): void => {
    for (const violation of found) {
      seen.set(fullNameOf(violation), violation);
    }
  };
  for (const op of ops) {
    applyOp(run, op);
    await settle(run.world);
    note(violationsOf(run.world.trace, { isEnd: false }));
  }
  run.world.trace.push({ kind: "ops_end" });
  await closeAndSettle(run.world);
  note(violationsOf(run.world.trace, { isEnd: true }));
  return { violations: [...seen.values()], trace: run.world.trace };
}

function isExcepted(violation: Violation, trace: Trace): boolean {
  return EXCEPTIONS.some(
    (exception) =>
      exception.invariant === violation.invariant &&
      exception.subject === violation.subject &&
      exception.holdsFor(trace, violation.about),
  );
}

/** The violations no exception excuses, by name. */
function unexcused(found: { readonly violations: readonly Violation[]; readonly trace: Trace }): string[] {
  return found.violations.filter((violation) => !isExcepted(violation, found.trace)).map(fullNameOf);
}

export { EXCEPTIONS, isExcepted, nameOf, runModel, unexcused };
