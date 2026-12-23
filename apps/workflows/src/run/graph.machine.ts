import type {
  CallResult,
  Json,
  Output,
  WorkflowEdge,
  WorkflowNode,
  WorkflowPlan,
} from "@seatd/workflow/plan";
import type { Acceptance, Activation, Branch, Effect, Graph, Principal, Version } from "./graph.types.ts";
import { authorize, checkResult, digest, expose, nodeOf, readValue } from "./values.policy.ts";

interface Transition {
  at: number;
  branch?: Branch | undefined;
  visible: Version[];
}

function activate(run: Graph, node: string, step: Transition): Activation {
  const spec = nodeOf(run, node);
  let deadline: number | null = null;
  if ("deadlineMs" in spec) {
    deadline = step.at + spec.deadlineMs;
  }
  const activation: Activation = {
    id: run.activations.length,
    node,
    visible: [...step.visible],
    sources: [],
    inputs: [],
    phase: "ready",
    attempts: 0,
    deadline,
    ...(step.branch !== undefined && { branch: step.branch }),
  };
  authorize(run, activation);
  const reads = [...spec.reads];
  if (spec.kind === "human") {
    reads.push(...spec.protects);
  }
  for (const read of reads) {
    activation.inputs.push(readValue(run, activation, read));
  }
  run.activations.push(activation);
  return activation;
}

function newRun(
  plan: WorkflowPlan,
  options: { id: string; at: number; initial?: readonly Acceptance[] },
): Graph {
  const run: Graph = {
    id: options.id,
    plan,
    digest: digest(plan),
    created: options.at,
    status: "running",
    activations: [],
    accepted: [...(options.initial ?? [])],
    cases: [],
    effects: [],
    counters: {},
    migrations: [],
  };
  const visible: Version[] = [];
  for (const fact of run.accepted) {
    expose(visible, fact);
  }
  activate(run, plan.start, { at: options.at, visible });
  return run;
}

function isObserving(effect: Effect): boolean {
  return effect.kind === "observe" && effect.state === "fenced";
}

function revoke(run: Graph, activation: Activation): void {
  if (activation.phase !== "accepted") {
    activation.phase = "cancelled";
  }
  for (const effect of run.effects.filter((candidate) => candidate.activation === activation.id)) {
    if (effect.state === "intended" || isObserving(effect)) {
      effect.state = "revoked";
    } else if (effect.state === "fenced" || effect.state === "actuated") {
      effect.state = "uncertain";
    }
    // A revoked verifier may own the last unused slot even if its producer
    // already archived. It still owes release, but never a new launch.
    if (effect.session !== undefined && effect.bundle !== undefined && effect.cleanup !== "settled") {
      effect.cleanup = "required";
    }
  }
  for (const step of run.cases) {
    if (step.activation === activation.id && step.answer === undefined) {
      step.isWithdrawn = true;
    }
  }
}

function stopRun(
  run: Graph,
  options: { status: "end" | "abort" | "cancelled"; reason?: string | undefined },
): void {
  if (run.status !== "running") {
    return;
  }
  run.status = options.status;
  if (options.reason !== undefined) {
    run.reason = options.reason;
  }
  for (const activation of run.activations) {
    revoke(run, activation);
  }
}

function targetOf(run: Graph, from: Activation, edge: WorkflowEdge): string {
  if (edge.max === undefined) {
    return edge.target;
  }
  const key = JSON.stringify([from.node, edge.outcome, from.branch?.fork]);
  const count = run.counters[key] ?? 0;
  if (count >= edge.max) {
    if (edge.exhausted === undefined) {
      throw new Error("missing exhaustion target");
    }
    return edge.exhausted;
  }
  run.counters[key] = count + 1;
  return edge.target;
}

function belongs(run: Graph, step: Activation, fork: number): boolean {
  let scope = step.branch;
  while (scope !== undefined) {
    if (scope.fork === fork) {
      return true;
    }
    scope = run.activations[scope.fork]?.branch;
  }
  return false;
}

function join(run: Graph, member: Activation, options: { branch: Branch; target: string; at: number }): void {
  const { branch, target, at } = options;
  const fork = run.activations[branch.fork];
  const spec = nodeOf(run, target);
  if (spec.kind !== "join" || fork?.phase !== "forked" || member.node !== branch.member) {
    throw new Error("unexpected fork member");
  }
  const winners = run.activations.filter(
    (step) => step.branch?.fork === fork.id && step.branch.member === step.node && step.phase === "accepted",
  );
  if (spec.mode === "all" && !spec.members.every((name) => winners.some((step) => step.node === name))) {
    return;
  }
  const visible = [...fork.visible];
  const outputs: Record<string, Json> = {};
  for (const step of winners) {
    const result = run.accepted[step.result ?? -1];
    if (result === undefined) {
      throw new Error("missing accepted fork output");
    }
    expose(visible, result);
    Object.defineProperty(outputs, step.node, { enumerable: true, value: result.output });
  }
  for (const step of run.activations) {
    if (belongs(run, step, fork.id) && step.phase !== "accepted") {
      revoke(run, step);
    }
  }
  fork.phase = "accepted";
  const next = activate(run, target, { visible, branch: fork.branch, at });
  for (const step of winners) {
    if (step.result !== undefined) {
      expose(next.sources, { node: step.node, version: step.result });
    }
  }
  next.inputs.push(outputs);
  next.hasSubstitute = winners.some(
    (candidate) =>
      run.accepted[candidate.result ?? -1]?.actor !== undefined &&
      nodeOf(run, candidate.node).kind !== "human",
  );
}

function leaveFork(
  run: Graph,
  fork: Activation,
  options: {
    outcome: "failed" | "replaced" | "cancelled";
    at: number;
  },
): void {
  const node = nodeOf(run, fork.node);
  if (node.kind !== "fork" || fork.phase !== "forked") {
    throw new Error("no live fork");
  }
  const spec = nodeOf(run, node.join);
  const edge = spec.edges.find((link) => link.outcome === options.outcome);
  if (edge === undefined) {
    throw new Error("join has no recovery edge");
  }
  for (const member of run.activations) {
    if (belongs(run, member, fork.id)) {
      revoke(run, member);
    }
  }
  fork.phase = "cancelled";
  activate(run, targetOf(run, fork, edge), { at: options.at, branch: fork.branch, visible: fork.visible });
}

function commitResult(
  run: Graph,
  activation: Activation,
  options: {
    result: CallResult;
    at: number;
    actor?: Principal;
    evidence?: string;
  },
): void {
  const { result, at } = options;
  if (activation.phase === "cancelled" || activation.phase === "accepted") {
    throw new Error("activation already closed");
  }
  authorize(run, activation);
  const spec = nodeOf(run, activation.node);
  checkResult(spec, result);
  const edge = spec.edges.find((e) => e.outcome === result.outcome);
  if (edge === undefined) {
    throw new Error("no matching outcome");
  }
  const accepted: Acceptance = {
    ...result,
    node: activation.node,
    version: run.accepted.length,
    activation: activation.id,
    sources: [...activation.sources],
    ...(options.actor !== undefined && { actor: options.actor }),
    ...(options.evidence !== undefined && { evidence: options.evidence }),
  };
  run.accepted.push(accepted);
  activation.phase = "accepted";
  activation.result = accepted.version;
  const visible = [...activation.visible];
  expose(visible, accepted);
  const target = targetOf(run, activation, edge);
  if (nodeOf(run, target).kind === "join" && activation.branch !== undefined) {
    join(run, activation, { branch: activation.branch, target, at });
  } else {
    activate(run, target, { visible, branch: activation.branch, at });
  }
}

function forkMembers(run: Graph, activation: Activation, at: number): void {
  const node = nodeOf(run, activation.node);
  if (node.kind !== "fork") {
    throw new Error("not a fork");
  }
  const joinNode = nodeOf(run, node.join);
  if (joinNode.kind !== "join") {
    throw new Error("missing join");
  }
  activation.phase = "forked";
  activation.deadline = at + joinNode.deadlineMs;
  for (const edge of node.edges) {
    activate(run, edge.target, {
      visible: activation.visible,
      branch: { fork: activation.id, member: edge.outcome },
      at,
    });
  }
}

function singleOutcome(node: WorkflowNode): string {
  const [first] = node.edges;
  if (first === undefined) {
    throw new Error("missing continuation");
  }
  return first.outcome;
}

function aggregate(output: unknown): Output {
  if (output === null || typeof output !== "object" || Array.isArray(output)) {
    throw new Error("missing join output");
  }
  const members: Output = Object.fromEntries(Object.entries(output));
  const findings = Object.values(members).some(
    (member) =>
      member !== null &&
      typeof member === "object" &&
      "hasBlockingFindings" in member &&
      member.hasBlockingFindings === true,
  );
  return { ...members, hasBlockingFindings: findings };
}

export { aggregate, commitResult, forkMembers, leaveFork, newRun, revoke, singleOutcome, stopRun };
