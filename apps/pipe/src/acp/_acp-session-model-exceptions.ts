import type { Trace } from "./_acp-model-trace.ts";
import { closeAndSettle, settle } from "./_acp-model-world.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import { applyOp, startModelRun } from "./_acp-session-model.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import {
  isCancelledAsSuccess,
  isDrainHeldAtClose,
  isDrainHeldAtExit,
  isOpenerRefusedUnderSteer,
  isOpenerResentOverSteer,
  isSteerLostToRelaunch,
} from "./_acp-session-model-conditions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * Runs one sequence of operations through the session and names the violations it shows, and the violations known
 * and judged. An exception excuses its violation only for the request or message the violation is about, in the
 * state its condition names (`_acp-session-model-conditions.ts`); the same violation about anything else still fails.
 * Its verdict is `intended` with the reason the code or the protocol gives, or `defect`: a known fault with its issue,
 * excused here only so the model can keep checking everything else.
 */

interface Exception {
  readonly invariant: Invariant;
  readonly subject: string;
  readonly verdict: "intended" | "defect";
  readonly why: string;
  /** The translator's functions that decide it. */
  readonly cite: string;
  /** Whether, in this run, the violation about this request or message is the known one. */
  holdsFor(trace: Trace, about: string | undefined): boolean;
  /** The shortest sequence that shows it; a test checks it still does. */
  readonly minimal: readonly ModelOp[];
}

const REVIVE_CITE = "executePromptTurn, canReviveEndedPrompt, reviveAndResendPrompt, submitSteer";

const EXCEPTIONS: readonly Exception[] = [
  {
    invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
    subject: "a steered message agy lost, in a turn that ended as a success",
    verdict: "defect",
    why:
      "When agy ends before answering a turn that drew nothing, the translator sends the turn's opening message to " +
      "the next agy (reviveAndResendPrompt) but not the messages steered into that turn (steerQueuedUser), whose " +
      "prompts ended with the old agy. Desktop was shown them, and the turn ends with a success result: they are " +
      "dropped without a word. #87.",
    cite: REVIVE_CITE,
    holdsFor: isSteerLostToRelaunch,
    minimal: [{ kind: "user" }, { kind: "user" }, { kind: "exit" }],
  },
  {
    invariant: "a message reaches agy again only after agy refused or lost it",
    subject: "after agy took its earlier prompt",
    verdict: "defect",
    why:
      "The same revive, when agy had already answered the turn's opening message and only a steered prompt was " +
      "open when it ended: the opening message is given to the next agy a second time, so agy runs it twice, while " +
      "the steered message it never answered is dropped. #87.",
    cite: REVIVE_CITE,
    holdsFor: isOpenerResentOverSteer,
    minimal: [{ kind: "user" }, { kind: "user" }, { kind: "finish", end: "end_turn" }, { kind: "exit" }],
  },
  {
    invariant: "a Desktop control request is answered by the end",
    subject: "seatd_drain_before_replace",
    verdict: "defect",
    why:
      "A drain is held while a turn agy began itself is open (createActionDrain answers drains only when none is). " +
      "When Desktop's input closes with such a turn open, closeAcpSession ends the turn but never answers or " +
      "refuses the held drain: the launcher's question is dropped unanswered. #86.",
    cite: "createActionDrain, answerDrains, closeAcpSession",
    holdsFor: isDrainHeldAtClose,
    minimal: [
      { kind: "initialize" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "drain", canInterrupt: false },
    ],
  },
  {
    invariant: "a Desktop control request is answered by the end",
    subject: "seatd_drain_before_replace",
    verdict: "defect",
    why:
      "The same held drain, when agy exits during a turn it began itself: detachDeadAcpSession ends the turn " +
      "without running the action runner again (closeSelfTurn with shouldKick false), and nothing else answers the " +
      "drain, so it stays held until some later action runs, or for good. #86.",
    cite: "detachDeadAcpSession, detachLiveWakeup, closeSelfTurn, answerDrains",
    holdsFor: isDrainHeldAtExit,
    minimal: [
      { kind: "initialize" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "drain", canInterrupt: false },
      { kind: "exit" },
    ],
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
      "Codex translator does the same. Reported for an issue; whether to follow Claude Code is the owner's call.",
    cite: "endPromptTurn, resultFrame",
    holdsFor: isCancelledAsSuccess,
    minimal: [{ kind: "user" }, { kind: "interrupt" }, { kind: "finish", end: "cancelled" }],
  },
  {
    invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
    subject: "the opening message agy refused, in a turn that ended as a success",
    verdict: "defect",
    why:
      "Once a message is steered into a turn, the translator waits only on the newest prompt (settledPromptAnswer), " +
      "and nothing watches the opening one's answer: submitSteer settles only the steered prompt, and retireSteer " +
      "puts back only a steered message. When agy refuses the opening message after the steer was sent, a race " +
      "with a refusal at the door, the opening message is neither given again nor reported, and the turn ends with " +
      "the steer's success. Reported for an issue.",
    cite: "beginSteerableTurn, submitSteer, settledPromptAnswer, retireSteer",
    holdsFor: isOpenerRefusedUnderSteer,
    minimal: [{ kind: "user" }, { kind: "user" }, { kind: "finish", end: "not_admitted" }],
  },
];

function nameOf(violation: Pick<Violation, "invariant" | "subject">): string {
  return `${violation.invariant}: ${violation.subject}`;
}

/** A violation's name with what it is about, so two about different requests or messages stay two. */
function fullNameOf(violation: Violation): string {
  return `${nameOf(violation)} (${violation.about ?? "-"})`;
}

/** Every violation over `ops`, once each, after every operation and at the end, with the run's trace. */
async function runModel(
  ops: readonly ModelOp[],
): Promise<{ readonly violations: readonly Violation[]; readonly trace: Trace }> {
  const run = startModelRun();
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

export type { Exception };
export { EXCEPTIONS, isExcepted, nameOf, runModel, unexcused };
