import type { Activation, Effect, Graph } from "./graph.types.ts";
import { mayHaveBegun, nodeOf, repeatable } from "./values.policy.ts";

/* Giving up a step: what becomes of what it asked, and of what it had under way. */

/** Nobody can answer what is asked about a step any more. */
function withdrawCases(run: Graph, step: Activation): void {
  for (const entry of run.cases) {
    if (entry.activation === step.id && entry.answer === undefined) {
      entry.isWithdrawn = true;
    }
  }
}

/** What an effect that is no longer wanted comes to. Only what may have done something is uncertain. */
function revokedState(run: Graph, effect: Effect): Effect["state"] {
  if (effect.state === "intended") {
    return "revoked";
  }
  if (effect.state !== "fenced" && effect.state !== "actuated") {
    return effect.state;
  }
  if (effect.session === undefined && repeatable(nodeOf(run, effect.node))) {
    return "revoked";
  }
  if (mayHaveBegun(effect)) {
    return "uncertain";
  }
  // Its session got no input, but may be there to retire.
  return "settled";
}

function revoke(run: Graph, activation: Activation): void {
  if (activation.phase !== "accepted") {
    activation.phase = "cancelled";
  }
  for (const effect of run.effects.filter((candidate) => candidate.activation === activation.id)) {
    effect.state = revokedState(run, effect);
    // A revoked verifier may own the last unused slot even if its producer
    // already archived. It still owes release, but never a new launch.
    if (effect.session !== undefined && effect.bundle !== undefined && effect.cleanup !== "settled") {
      effect.cleanup = "required";
    }
  }
  withdrawCases(run, activation);
}

export { revoke, withdrawCases };
