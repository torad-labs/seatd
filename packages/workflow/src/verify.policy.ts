import { analyze } from "./analysis.policy.ts";
import type { Output, ResultSchema, Verification } from "./plan.types.ts";
import { validOutput as conforms, shape, Violation } from "./schema.policy.ts";
import { scopes } from "./scope.policy.ts";
import { structure } from "./structure.policy.ts";
import { publications } from "./verified-output.policy.ts";

function verifyPlan(value: unknown): Verification {
  try {
    shape(value);
    structure(value);
    scopes(value);
    publications(value);
    const demand = analyze(value);
    return {
      ok: true,
      plan: value,
      demand,
      proved: [
        "All cycles have finite budgets and exhaustion routes; waits have producers and deadlines.",
        "Declared reads and current approvals hold across choices, repeats and scoped joins.",
        "Parallel arms do not contend for a session. Session templates, roles and artifact digests are present.",
      ],
      cases: value.cases.map((record) => record.name),
      assumptions: [
        "Cases are declarations, not executed by check. Run workflow test for evidence.",
        "Demand is a safe upper bound; repeated counters may exhaust on any subsequent traversal.",
        "At launch the configured adapters implement the listed interfaces and actions and roles are authorized.",
        "Pinned programs are trusted; their purity, reported facts, external progress and recovery require supervision.",
      ],
    };
  } catch (error) {
    if (error instanceof Violation) {
      return { ok: false, diagnostics: [error.diagnostic] };
    }
    throw error;
  }
}

/** Validate a supplied result independently of its transport or producer. */
function validOutput(schema: ResultSchema, output: unknown): output is Output {
  return conforms(schema, output);
}

export { validOutput, verifyPlan };
