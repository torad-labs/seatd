import { nextEvidence } from "./evidence.policy.ts";
import { released } from "./finalizer.policy.ts";
import type { Admission, Cut, Entry } from "./reactions.types.ts";

/** A deterministic rule failure belongs to this run, including when replayed on boot.
 * Invalid external inputs and storage errors never become program outcomes. */
export function localStep(
  admission: Admission,
  before: Cut,
  { step, apply }: { step: Omit<Entry, "cut">; apply(): Cut },
): Cut {
  const reducing =
    step.input.kind === "reduce" &&
    (before.phase === "answered" ||
      before.phase === "pending" ||
      (before.phase === "waiting" &&
        before.frontier !== undefined &&
        nextEvidence(before.frontier) !== undefined));
  const expiring =
    step.input.kind === "expire" &&
    before.phase === "waiting" &&
    (step.at >= before.deadline ||
      (before.timer?.status === "pending" && step.at >= before.timer.deadline) ||
      Object.values(before.awakeables ?? {}).some(
        (wake) => wake.status === "pending" && step.at >= wake.deadline,
      ));
  if (!(reducing || expiring)) {
    return apply();
  }
  try {
    return apply();
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return {
      ...before,
      ...released(before),
      phase: "closed",
      disposition: "failure",
      ruleFailure: { event: before.event, message: error.message },
      owner: admission.principal,
    };
  }
}
