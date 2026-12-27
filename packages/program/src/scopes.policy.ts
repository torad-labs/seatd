import type {
  Capability,
  CleanupIntent,
  ClusterSpec,
  Controller,
  Exit,
  Reducer,
  ScopeSpec,
} from "./program.types.ts";
import { named } from "./requirements.policy.ts";

/** Reject cycles composed solely of synchronous emit microsteps. */
function checkEmitAcyclicity(
  controllers: Readonly<Record<string, Controller>>,
  exitsOf: (
    rule: Controller,
    reducer: Reducer | undefined,
  ) => readonly { readonly kind: string; readonly port?: string }[],
  reducers: Readonly<Record<string, Reducer>>,
): void {
  const emitEdges = new Map<string, readonly string[]>();
  for (const [event, rule] of Object.entries(controllers)) {
    const targets: string[] = [];
    for (const exit of exitsOf(rule, reducers[event])) {
      if (exit.kind === "emit" && exit.port !== undefined) {
        targets.push(exit.port);
      }
    }
    if (targets.length > 0) {
      emitEdges.set(event, targets);
    }
  }
  const color = new Map<string, 1 | 2>();
  const stack: string[] = [];

  function visit(node: string): void {
    color.set(node, 1);
    stack.push(node);
    for (const next of emitEdges.get(node) ?? []) {
      const state = color.get(next);
      if (state === 1) {
        const start = stack.indexOf(next);
        const cycle = [...stack.slice(start), next];
        throw new Error(`EMIT_CYCLE: ${cycle.join(" → ")}`);
      }
      if (state === undefined) {
        visit(next);
      }
    }
    stack.pop();
    color.set(node, 2);
  }

  for (const event of [...emitEdges.keys()].toSorted()) {
    if (color.get(event) === undefined) {
      visit(event);
    }
  }
}

function checkKeyedScope(entry: Extract<ScopeSpec, { kind: "keyed" }>, events: ReadonlySet<string>): void {
  if (
    !named(entry.keyField) ||
    (entry.policy !== "replace-by-key" && entry.policy !== "reject-duplicate") ||
    !Array.isArray(entry.events) ||
    entry.events.length === 0
  ) {
    throw new Error(`${entry.id}: invalid keyed scope`);
  }
  for (const event of entry.events) {
    if (event === "program.started") {
      throw new Error(`${entry.id}: startup cannot be redelivered by a keyed scope`);
    }
    if (!events.has(event)) {
      throw new Error(`${entry.id}: undeclared keyed scope event ${event}`);
    }
  }
}

function validateScopes(scopes: readonly ScopeSpec[] | undefined, events: ReadonlySet<string>): ScopeSpec[] {
  if (!scopes) {
    return [];
  }
  const byId = new Map<string, ScopeSpec>();
  for (const entry of scopes) {
    if (!named(entry.id)) {
      throw new Error(`Invalid scope: ${entry.id}`);
    }
    const existing = byId.get(entry.id);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(entry)) {
        throw new Error(`Duplicate scope: ${entry.id}`);
      }
    } else {
      checkKeyedScope(entry, events);
      byId.set(entry.id, entry);
    }
  }
  return [...byId.values()];
}

function checkMembership(cluster: ClusterSpec): void {
  for (const keys of [cluster.children, cluster.ruleIds]) {
    if (
      keys !== undefined &&
      (!(Array.isArray(keys) && keys.every(named)) || new Set(keys).size !== keys.length)
    ) {
      throw new Error(`${cluster.name}: invalid cluster membership`);
    }
  }
}

function checkCluster(cluster: ClusterSpec, capIds: ReadonlySet<string>): void {
  const { budget, caps, wires, drainOrder } = cluster;
  if (
    !Number.isSafeInteger(budget.maxActions) ||
    budget.maxActions < 1 ||
    !Number.isSafeInteger(budget.timeoutMs) ||
    budget.timeoutMs < 1
  ) {
    throw new Error(`${cluster.name}: expected positive cluster budget`);
  }
  checkMembership(cluster);
  const members = new Set(caps);
  for (const id of caps) {
    if (!capIds.has(id)) {
      throw new Error(`${cluster.name}: unknown capability ${id}`);
    }
  }
  for (const wire of wires) {
    if (!(members.has(wire.from) && members.has(wire.to) && named(wire.port))) {
      throw new Error(`${cluster.name}: invalid cluster wire ${wire.from} → ${wire.to}`);
    }
  }
  if (
    drainOrder.length !== members.size ||
    !drainOrder.every((id) => members.has(id)) ||
    new Set(drainOrder).size !== members.size
  ) {
    throw new Error(`${cluster.name}: drainOrder must cover every cluster capability exactly once`);
  }
}

function validateClusters(
  clusters: readonly ClusterSpec[] | undefined,
  caps: readonly Capability[] | undefined,
): void {
  if (!clusters) {
    return;
  }
  const capIds = new Set((caps ?? []).map((entry) => entry.id));
  const names = new Set<string>();
  for (const cluster of clusters) {
    if (!named(cluster.name) || names.has(cluster.name)) {
      throw new Error(`Invalid or duplicate cluster: ${cluster.name}`);
    }
    names.add(cluster.name);
    checkCluster(cluster, capIds);
  }
  checkNesting(clusters, names);
}

function checkChildren(unit: ClusterSpec, clusters: readonly ClusterSpec[]): void {
  for (const id of unit.children ?? []) {
    const child = clusters.find((candidate) => candidate.name === id);
    if (
      !child ||
      child.caps.some((cap) => !unit.caps.includes(cap)) ||
      child.ruleIds?.some((rule) => !unit.ruleIds?.includes(rule))
    ) {
      throw new Error(`${unit.name}: invalid nested cluster ${id}`);
    }
  }
}

function checkNesting(clusters: readonly ClusterSpec[], names: ReadonlySet<string>): void {
  const pending = new Set(names);
  while (pending.size > 0) {
    const before = pending.size;
    for (const unit of clusters) {
      if (pending.has(unit.name)) {
        checkChildren(unit, clusters);
        if (!unit.children?.some((id) => pending.has(id))) {
          pending.delete(unit.name);
        }
      }
    }
    if (before === pending.size) {
      throw new Error(`Cyclic nested clusters: ${[...pending].join(", ")}`);
    }
  }
}

function addCleanups(cleanups: readonly CleanupIntent[] | undefined, actions: Set<string>): void {
  for (const cleanup of cleanups ?? []) {
    actions.add(cleanup.action);
  }
}

function collectActions(exits: readonly Exit[], actions: Set<string>): void {
  for (const exit of exits) {
    if (exit.kind !== "stop") {
      addCleanups(exit.onExit, actions);
    }
    if (exit.kind === "request") {
      actions.add(exit.action);
      if (exit.reply) {
        collectActions([exit.reply.wake], actions);
      }
    } else if (exit.kind === "awakeable") {
      collectActions([exit.onExpire], actions);
    }
  }
}

function seedQueue(scopes: readonly ScopeSpec[]): { event: string; depth: number }[] {
  const keyed = scopes.filter((entry) => entry.kind === "keyed").flatMap((entry) => entry.events);
  return ["program.started", ...keyed].map((event) => ({ event, depth: 0 }));
}

export { checkEmitAcyclicity, collectActions, seedQueue, validateClusters, validateScopes };
