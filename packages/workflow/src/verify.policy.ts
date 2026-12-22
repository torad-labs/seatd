import { analyze } from "./analysis.policy.ts";
import type { Output, ResultSchema, Verification, WorkflowNode, WorkflowPlan } from "./plan.types.ts";
import { validOutput as conforms, shape, Violation } from "./schema.policy.ts";
import { scopes } from "./scope.policy.ts";
import { structure } from "./structure.policy.ts";
import { PUBLISH_VERIFIED, publications } from "./verified-output.policy.ts";

/** Whether a step runs a program of the author's that says nothing of why it fails. Publishing a report is ours. */
function isSilent(node: WorkflowNode): boolean {
  return (
    (node.kind === "activity" || node.kind === "decision") &&
    node.diagnostic === undefined &&
    node.artifact.code !== PUBLISH_VERIFIED
  );
}

/** Programs that fail without a word leave the resolver to guess, and it may not know that. */
function untoldFailures(plan: WorkflowPlan): readonly string[] {
  const silent = Object.entries(plan.nodes)
    .filter(([, node]) => isSilent(node))
    .map(([name]) => name);
  if (plan.resolver === undefined || silent.length === 0) {
    return [];
  }
  return [
    `The resolver is told only the exit code when one of these fails, as they set no diagnostic: ${silent.join(", ")}.`,
  ];
}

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
        ...untoldFailures(value),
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
