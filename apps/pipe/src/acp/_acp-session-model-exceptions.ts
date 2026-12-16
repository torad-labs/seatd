import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { closeAndSettle, settle } from "./_acp-model-world.ts";
import { CONFIG_EXCEPTIONS, type Exception } from "./_acp-session-config-exceptions.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { applyOp, startModelRun } from "./_acp-session-model.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import {
  isCancelledAsSuccess,
  isDrainHeldAtClose,
  isDrainHeldAtExit,
  isFailedAfterModeRevive,
  isOpenerRefusedAfterSteer,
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

const REVIVE_CITE = "executePromptTurn, canReviveEndedPrompt, reviveAndResendPrompt, submitSteer";

const MODE_REVIVE_WHY =
  "A permission-mode change in flight when agy ends brings agy back itself (reviveAfterEndedMode), outside the " +
  "queue the messages wait in. When that open fails (agy refuses a model change staged for it, or ends while " +
  "opening), the change is answered with the open's error, and later messages are failed with that same reason " +
  "although a later agy opened, without ever being given to it. #TBD-3.";
const MODE_REVIVE_CITE = "reviveAfterEndedMode, ensureLiveSession, executePromptTurn";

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
    minimal: [{ kind: "user" }, { kind: "user" }, { kind: "exit" }],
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
      "Codex translator does the same. #90; whether to follow Claude Code is the owner's call.",
    cite: "endPromptTurn, resultFrame",
    holdsFor: isCancelledAsSuccess,
    minimal: [{ kind: "user" }, { kind: "interrupt" }, { kind: "finish", end: "cancelled" }],
  },
  {
    invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
    subject: "the opening message agy refused, in a turn that ended as a success",
    verdict: "defect",
    why:
      "agy refuses a turn's opening message at the door, but its refusal reaches the translator only after a message " +
      "was steered into the turn (here the open was held while agy ended and came back). The opening message is " +
      "neither given again nor reported, and the turn ends with the steered message's success. #89.",
    cite: "executePromptTurn, submitSteer, endPromptTurn",
    holdsFor: isOpenerRefusedAfterSteer,
    minimal: [
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "exit", isPromptFirst: false },
      { kind: "effort", level: "low" },
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: false },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
    ],
  },
  {
    invariant: "Desktop is told a message could not run only when agy could not start",
    subject: "an error result for a message agy did not hold, though agy never failed to start",
    verdict: "defect",
    why: MODE_REVIVE_WHY,
    cite: MODE_REVIVE_CITE,
    holdsFor: isFailedAfterModeRevive,
    minimal: [
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "mode", mode: "default" },
      { kind: "slow_open", isSlow: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "user" },
    ],
  },
  {
    invariant: "an effort agy refused never keeps a message from running",
    subject: "a message that never reached agy after it refused an effort",
    verdict: "defect",
    why: MODE_REVIVE_WHY,
    cite: MODE_REVIVE_CITE,
    holdsFor: isFailedAfterModeRevive,
    minimal: [
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "mode", mode: "default" },
      { kind: "exit", isPromptFirst: false },
      { kind: "exit", isPromptFirst: false },
      { kind: "user" },
    ],
    flags: { model: DEFAULT_FLAGS.model, effort: "low" },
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

/** Every violation over `ops`, once each, after every operation and at the end, with the run's trace. */
async function runModel(
  ops: readonly ModelOp[],
  flags?: Exception["flags"],
): Promise<{ readonly violations: readonly Violation[]; readonly trace: Trace }> {
  const run = startModelRun(flags);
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
