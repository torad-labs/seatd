import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { closeAndSettle, settle } from "./_acp-model-world.ts";
import { CONFIG_EXCEPTIONS, type Exception } from "./_acp-session-config-exceptions.ts";
import { GIVEN_BACK_EXCEPTIONS } from "./_acp-session-given-back-exceptions.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { applyOp, startModelRun } from "./_acp-session-model.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import {
  isCancelledAsSuccess,
  isCreditedWithLostCopy,
  isOpenerResentAfterRead,
  isReadSteerLostToRelaunch,
  isSentNowAhead,
  isSteerHeldPastFailure,
} from "./_acp-session-model-conditions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { AcpSessionDeps } from "./acp.types.ts";

/*
 * Runs one sequence of operations through the session and names the violations it shows, and the violations known
 * and judged. An exception excuses its violation only for the request or message the violation is about, in the
 * state its condition names (`_acp-session-model-conditions.ts`); the same violation about anything else still fails.
 * Its verdict is `intended` with the reason the code or the protocol gives, or `defect`: a known fault with its issue,
 * excused here only so the model can keep checking everything else.
 */

const REVIVE_CITE = "executePromptTurn, canReviveEndedPrompt, reviveAndResendPrompt";

const EXCEPTIONS: readonly Exception[] = [
  {
    invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
    subject: "a steered message agy lost, in a turn that ended as a success",
    verdict: "defect",
    why:
      "The same revive, when agy had read a message steered into the turn, or given after the turn's own message in " +
      "one prompt, before it ended, or was given it before any read of that agy's own could be seen: the translator " +
      "gives the turn's opening message to the next agy (reviveAndResendPrompt) and the turn ends with a success, " +
      "while the steered message, which may not have been acted on, is neither given again nor reported. #87. A " +
      "read seen means the message is done on that agy, and where none can be seen the pipe gives no more than main.",
    cite: REVIVE_CITE,
    holdsFor: isReadSteerLostToRelaunch,
    minimal: [
      { kind: "user" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "exit", isPromptFirst: false },
    ],
  },
  {
    invariant:
      "a message reaches agy again only after agy refused or lost it, or was stopped before reading it",
    subject: "after agy took its earlier prompt",
    verdict: "defect",
    why:
      "When agy ends before a turn drew anything, the translator gives the turn's opening message to the next agy. " +
      "When agy had read that message and answered its prompt as a message was steered in, it is given a second " +
      "time, so agy runs it twice; the steered message it had not read goes to the next agy after it. #87.",
    cite: REVIVE_CITE,
    holdsFor: isOpenerResentAfterRead,
    minimal: [{ kind: "user" }, { kind: "read", isCut: false }, { kind: "user" }, { kind: "exit" }],
  },
  {
    invariant: "a turn agy stopped ends with an error result, as Claude Code's does",
    subject: "a turn agy ended as cancelled, reported as a success",
    verdict: "defect",
    why:
      "Claude Code ends a turn Desktop interrupted with an error result (subtype error_during_execution, is_error " +
      'true, errors ["interrupted"]; the recorded Desktop session\'s second turn). The translator writes a success ' +
      "result with stop_reason cancelled (endPromptTurn passes no error for any result answer), so Desktop shows a " +
      "stopped turn as one that finished. The corpus replay pins this divergence (EXPECTED_MILESTONES), and the " +
      "Codex translator does the same. #90; whether to follow Claude Code is the owner's call.",
    cite: "endPromptTurn, resultFrame",
    holdsFor: isCancelledAsSuccess,
    minimal: [{ kind: "user" }, { kind: "interrupt" }, { kind: "finish", end: "cancelled" }],
  },
  {
    invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
    subject: "a steered message agy refused, in a turn that ended as a success",
    verdict: "defect",
    why:
      "When a steered message's request fails after agy took it (an internal error rather than a refusal at the " +
      "door) and agy's transcript shows it read the message, the translator does not give it again, since agy has " +
      "it (retireSteer, withdrawReadSteer), and the turn ends on the answer to the prompt before it, a success: the " +
      "person is not told the message failed. Found by the model's read operation; reported with the steered-message " +
      "read change.",
    cite: "retireSteer, settledPromptAnswer, endPromptTurn",
    holdsFor: isSteerHeldPastFailure,
    minimal: [
      { kind: "user" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "finish", end: "failed" },
    ],
  },
  {
    invariant:
      "a steered message agy refused in a turn a Stop ended is answered once as stopped and never given to agy again",
    subject: "a refused steer of a stopped turn, never answered as stopped",
    verdict: "defect",
    why:
      "The same message, failed and read, in a turn the person stopped: the translator takes it as one agy has " +
      "(retireSteer, withdrawReadSteer), so it gets no answer saying it was stopped.",
    cite: "retireSteer, settledPromptAnswer, endPromptTurn",
    holdsFor: isSteerHeldPastFailure,
    minimal: [
      { kind: "user", priority: "later" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "read", isCut: true },
      { kind: "read", isCut: false },
      { kind: "finish", end: "failed" },
    ],
  },
  {
    invariant:
      "a person's steered message is echoed to Desktop only after agy's read of it, and before the turn's result",
    subject: "an echo before agy read the message",
    verdict: "intended",
    why:
      "A read agy cut short can fit both the copy a lost agy kept and the prompt given again to the next agy carrying " +
      "the same message and one after it. Whether a resumed agy reads such a copy is not known, so the read is taken " +
      "as the read of every message either carried: where agy reads the copy first, the later message is shown a " +
      "little before agy reads the prompt it still holds, and reads next. Taken as unread instead, it would be given " +
      "to agy once more at a Stop where agy read the prompt, and run twice.",
    cite: "withUnnamedRead, observeInputRead",
    holdsFor: isCreditedWithLostCopy,
    minimal: [
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: true },
    ],
    flags: { ...DEFAULT_FLAGS, isLostCopyRead: true },
  },
  {
    invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
    subject: "a steered message agy was stopped before reading, in a turn that ended as a success",
    verdict: "intended",
    why:
      "The same read the echo rule takes as the read of every message a prompt either carried: a steered message " +
      "given with the turn's own to the agy resuming the conversation, shown at the cut read of the copy the lost " +
      "agy kept, is not given again when that turn ends cancelled. Taken as unread instead, it would be given to agy " +
      "once more, where agy read the prompt it held, and run twice.",
    cite: "withUnnamedRead, noteJoinedRead, unreadAtEnd",
    holdsFor: isCreditedWithLostCopy,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: true },
      { kind: "user", priority: "later" },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: true },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS, isLostCopyRead: true },
  },
  {
    invariant: "a message agy let go of unread is given to agy again",
    subject: "a message agy held only as the copy it kept, which it reads and does not act on",
    verdict: "intended",
    why:
      "The cost of taking a read that fits both a lost agy's copy and the prompt given again as the read of every " +
      "message either carried: where agy read only the copy, and exits too before it reads the prompt it holds, the " +
      "later message, already shown, is not given to agy a third time. Agy saw it only as history. Taken as unread " +
      "instead, the same exit after a read of the prompt would give it to agy again, and run it twice.",
    cite: "withUnnamedRead, noteJoinedRead",
    holdsFor: isCreditedWithLostCopy,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "read", isCut: true },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { ...DEFAULT_FLAGS, isLostCopyRead: true },
  },
  {
    invariant: "messages first reach agy in the order Desktop sent them",
    subject: "a message overtook one sent before it",
    verdict: "intended",
    why:
      "Desktop's Send now on a waiting message (update_queued_message, priority now) asks for that message to go " +
      'first. It is queued as a message sent at priority "now" is: ahead of the messages still waiting, never past ' +
      "a mode change it waits for or a message a Stop reached, and the work agy is doing is stopped for it. A line " +
      'Desktop sends at priority "now" goes ahead the same way.',
    cite: "handleSendNowControl, enqueuePriorityNow, sendNowBarrierOf",
    holdsFor: isSentNowAhead,
    minimal: [
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "user" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
    ],
  },
  ...GIVEN_BACK_EXCEPTIONS,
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
  const run = startModelRun(flags, sendNowRows);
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
