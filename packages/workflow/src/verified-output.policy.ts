import type { WorkflowPlan } from "./plan.types.ts";
import { reject } from "./schema.policy.ts";
import { at } from "./structure.policy.ts";

/** A checked producer publishes the original report, never a verifier's replacement text.
 * This is a pinned subprocess program, not executable configuration for the verifier. */
const PUBLISH_VERIFIED = `const { inputs: [output, ...verdicts] } = JSON.parse(await Bun.stdin.text());
if (!verdicts.length || !verdicts.every(v => v.ok === true)) throw Error("unverified report");
await Bun.write(Bun.stdout, JSON.stringify({ outcome: "accepted", output }));`;

/** A jump into the middle would let an old positive verdict publish a newer report. */
function onlyFrom(plan: WorkflowPlan, id: string, source: string): void {
  if (plan.start === id) {
    reject("verification", "Cannot enter an acceptance chain partway through", [id]);
  }
  for (const [name, node] of Object.entries(plan.nodes)) {
    for (const edge of node.edges) {
      if (edge.exhausted === id || (edge.target === id && (source !== name || edge.max !== undefined))) {
        reject("verification", "A jump bypasses verification", [name, id]);
      }
    }
  }
}

function checkGuard(plan: WorkflowPlan, id: string, target: string): void {
  const gate = at(plan, id);
  const yes = gate.edges.find((edge) => edge.outcome === "yes");
  const no = gate.edges.find((edge) => edge.outcome === "no");
  if (
    gate.kind !== "branch" ||
    gate.isNegated ||
    gate.equals !== true ||
    gate.reads[0]?.node !== target ||
    gate.reads[0].field !== "ok" ||
    no === undefined ||
    at(plan, no.target).kind !== "abort" ||
    yes === undefined ||
    yes.max !== undefined ||
    no.max !== undefined
  ) {
    reject("verification", "A verifier must abort on a negative result", [target, id]);
  }
  onlyFrom(plan, id, target);
}

function checkVerdict(plan: WorkflowPlan, report: string, verdict: string): void {
  const producer = at(plan, report);
  const step = at(plan, verdict);
  if (producer.kind === "agent" && step.kind === "agent" && producer.session === step.session) {
    reject("verification", "A producer cannot verify its own report", [report, verdict]);
  }
  if (
    (step.kind !== "agent" && step.kind !== "activity") ||
    step.result.ok !== "boolean" ||
    step.reads[0]?.node !== report ||
    step.reads[0].field !== "$" ||
    step.reads[0].fallback !== undefined
  ) {
    reject("verification", "The verdict must assess this report", [report, verdict]);
  }
}

function checkPublication(plan: WorkflowPlan, id: string): void {
  const { reads } = at(plan, id);
  const [report, ...verdicts] = reads;
  if (
    report === undefined ||
    at(plan, report.node).kind !== "agent" ||
    verdicts.length === 0 ||
    reads.some((read) => read.field !== "$" || read.fallback !== undefined)
  ) {
    reject("verification", "A publication needs the report and its verdicts", [id]);
  }
  let previous = report.node;
  for (const verdict of verdicts) {
    checkVerdict(plan, report.node, verdict.node);
    onlyFrom(plan, verdict.node, previous);
    previous = `${verdict.node}.passed`;
    checkGuard(plan, previous, verdict.node);
  }
  onlyFrom(plan, id, previous);
}

function publications(plan: WorkflowPlan): void {
  for (const [id, node] of Object.entries(plan.nodes)) {
    if (node.kind === "decision" && node.artifact.code === PUBLISH_VERIFIED) {
      checkPublication(plan, id);
    }
  }
}

/** Reserve the first verifier with its producer, even though it cannot run until
 * the report is present. Use the checked graph, not a naming convention. */
function verifierFor(plan: WorkflowPlan, id: string): string | undefined {
  const producer = at(plan, id);
  if (producer.kind !== "agent") {
    return undefined;
  }
  const next = producer.edges[0]?.target;
  if (next === undefined || at(plan, next).kind !== "agent") {
    return undefined;
  }
  for (const node of Object.values(plan.nodes)) {
    if (
      node.kind === "decision" &&
      node.artifact.code === PUBLISH_VERIFIED &&
      node.reads[0]?.node === id &&
      node.reads[1]?.node === next
    ) {
      return next;
    }
  }
  return undefined;
}

/** Neither a human substitute for a mandatory verdict nor a substitute for
 * the publication may manufacture checked evidence. A refusal is still safe. */
function needsEvidence(plan: WorkflowPlan, id: string): boolean {
  return Object.entries(plan.nodes).some(
    ([name, node]) =>
      node.kind === "decision" &&
      node.artifact.code === PUBLISH_VERIFIED &&
      (name === id || node.reads.slice(1).some((read) => read.node === id)),
  );
}

export { needsEvidence, PUBLISH_VERIFIED, publications, verifierFor };
