import type { CallResult, Json, WorkflowNode, WorkflowRead } from "@seatd/workflow/plan";
import { needsEvidence } from "@seatd/workflow/verification";
import { validOutput } from "@seatd/workflow/verify";
import type { Acceptance, Activation, Effect, Graph, Version } from "./graph.types.ts";

function digest(value: unknown): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(value), "hex");
}

function nodeOf(run: Graph, id: string): WorkflowNode {
  const node = run.plan.nodes[id];
  if (!Object.hasOwn(run.plan.nodes, id) || node === undefined) {
    throw new Error(`unknown workflow node: ${id}`);
  }
  return node;
}

function resolve(run: Graph, visible: Version[], node: string): Acceptance | undefined {
  const ref = visible.find((entry) => entry.node === node);
  if (ref === undefined) {
    return undefined;
  }
  const result = run.accepted[ref.version];
  if (result?.node !== node) {
    throw new Error("invalid acceptance reference");
  }
  return result;
}

function expose(visible: Version[], ref: Version): void {
  const index = visible.findIndex((entry) => entry.node === ref.node);
  const version = { node: ref.node, version: ref.version };
  if (index < 0) {
    visible.push(version);
  } else {
    visible[index] = version;
  }
}

function effectKind(node: WorkflowNode): Effect["kind"] {
  switch (node.kind) {
    case "agent":
    case "decision":
    case "activity":
    case "observe":
      return node.kind;
    case "decide":
      return "escalation";
    default:
      throw new Error("node cannot issue an effect");
  }
}

function factsOf(run: Graph, result: Acceptance): Json {
  // Bind to this exact acceptance, not to the latest attempt with the same name.
  if (result.actor !== undefined) {
    return [];
  }
  const step = run.activations[result.activation];
  const effect = run.effects.find((e) => e.activation === result.activation && e.attempt === step?.attempts);
  return effect?.facts ?? [];
}

function readValue(run: Graph, activation: Activation, read: WorkflowRead): Json {
  const result = resolve(run, activation.visible, read.node);
  if (result !== undefined) {
    expose(activation.sources, result);
    if (read.field === "$") {
      return result.output;
    }
    if (read.field === "$outcome") {
      return result.outcome;
    }
    if (read.field === "$pipeFacts") {
      return factsOf(run, result);
    }
    const value = result.output[read.field];
    if (Object.hasOwn(result.output, read.field) && value !== undefined) {
      return value;
    }
  }
  if (read.fallback !== undefined) {
    return read.fallback;
  }
  throw new Error(`missing accepted output: ${read.node}.${read.field}`);
}

function current(visible: Version[], versions: readonly Version[]): boolean {
  return versions.every((v) => visible.some((ref) => ref.node === v.node && ref.version === v.version));
}

function authorize(run: Graph, activation: Activation): void {
  const node = nodeOf(run, activation.node);
  if (run.status !== "running" || !current(activation.visible, activation.sources)) {
    throw new Error("revoked or stale activation");
  }
  for (const gate of node.requires) {
    const receipt = resolve(run, activation.visible, gate);
    if (receipt?.output.approved !== true || !current(activation.visible, receipt.sources)) {
      throw new Error(`missing current approval: ${gate}`);
    }
    expose(activation.sources, receipt);
  }
}

function checkOutput(node: WorkflowNode, output: unknown): void {
  if (!validOutput(node.result, output)) {
    throw new Error("missing or invalid workflow result field");
  }
}

function answerOf(run: Graph, step: Activation, result: CallResult): CallResult {
  const node = nodeOf(run, step.node);
  if ("recovery" in node && node.recovery === "retry-only") {
    throw new Error("retry-only step requires its own result");
  }
  if (needsEvidence(run.plan, step.node) && (node.kind === "decision" || result.output.ok !== false)) {
    throw new Error("mandatory verification requires the original evidence");
  }
  if (node.kind === "human" && node.protects.length > 0) {
    const { approved } = result.output;
    if (typeof approved !== "boolean") {
      throw new Error("expected explicit approved boolean");
    }
    if ((result.outcome === "approved") !== approved) {
      throw new Error("approval outcome contradicts verdict");
    }
    checkOutput(node, result.output);
  }
  return result;
}

function repeatable(node: WorkflowNode): boolean {
  return (
    node.kind === "observe" ||
    node.kind === "decision" ||
    (node.kind === "activity" && node.effect === "read")
  );
}

/**
 * Whether the work of a step that has not answered may have begun. A session is given its input only once its Fleet
 * attempt is on record here, and a program may run from the moment it is fenced.
 */
function mayHaveBegun(effect: Effect): boolean {
  return effect.state !== "intended" && (effect.session === undefined || effect.fleetAttempt !== undefined);
}

function checkResult(node: WorkflowNode, result: CallResult): void {
  checkOutput(node, result.output);
  if (!node.edges.some((edge) => edge.outcome === result.outcome)) {
    throw new Error(`undeclared outcome: ${result.outcome}`);
  }
}

export {
  answerOf,
  authorize,
  checkOutput,
  checkResult,
  current,
  digest,
  effectKind,
  expose,
  mayHaveBegun,
  nodeOf,
  readValue,
  repeatable,
  resolve,
};
