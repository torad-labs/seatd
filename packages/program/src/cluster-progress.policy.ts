import { refusalFor, routeAction } from "./authority.policy.ts";
import { budgetOwners } from "./cluster-budget.policy.ts";
import { possibleFromIntent } from "./program-checks.policy.ts";
import type {
  CheckObjective,
  Contract,
  Controller,
  Exit,
  Reducer,
  ScopeSpec,
  Source,
} from "./program-data.types.ts";
import { destinations } from "./proof-events.policy.ts";
import { seedQueue } from "./scopes.policy.ts";

interface Position {
  event: string;
  depth: number;
  spent: ReadonlyMap<string, number>;
}
interface Graph {
  readonly objective: CheckObjective;
  readonly source: Source;
  readonly controllers: Readonly<Record<string, Controller>>;
  readonly reducers: Readonly<Record<string, Reducer>>;
}
const maxPositions = 16_384;

function dominates(a: Position, b: Position): boolean {
  if (a.depth > b.depth) {
    return false;
  }
  for (const [name, count] of a.spent) {
    if (count > (b.spent.get(name) ?? 0)) {
      return false;
    }
  }
  return true;
}

function actionOf(exit: Exit): string | undefined {
  if (exit.kind === "request") {
    return exit.action;
  }
  if (exit.kind === "attach") {
    return exit.port;
  }
  return undefined;
}

function debit(
  graph: Graph,
  position: Position,
  step: { rule: Controller; action: string },
): Position | string {
  const { rule, action } = step;
  const spent = new Map(position.spent);
  const owners = budgetOwners(
    { caps: graph.source.caps, clusters: graph.source.clusters, objective: graph.objective },
    action,
    rule.id,
  );
  for (const owner of owners) {
    const count = (spent.get(owner.name) ?? 0) + 1;
    if (count > owner.budget.maxActions) {
      return `${rule.id} → ${action} exceeds ${owner.name} (${owner.budget.maxActions} actions)`;
    }
    spent.set(owner.name, count);
  }
  return { event: position.event, depth: position.depth + 1, spent };
}

function enqueueDestinations(
  queue: Position[],
  next: Position,
  exit: Exit,
  contract: Contract,
): Exit | undefined {
  if (exit.kind === "awakeable") {
    queue.push({ ...next, event: exit.port });
    return exit.onExpire;
  }
  if (exit.kind === "request" && exit.reply) {
    for (const event of Object.keys(contract.effects[exit.action]?.outcomes ?? {})) {
      if (event !== exit.reply.accepted) {
        queue.push({ ...next, event });
      }
    }
    return exit.reply.wake;
  }
  for (const event of destinations([exit], contract)) {
    queue.push({ ...next, event });
  }
  return undefined;
}

function retain(seen: Map<string, Position[]>, position: Position): boolean {
  const prior = seen.get(position.event) ?? [];
  if (prior.some((other) => dominates(other, position))) {
    return false;
  }
  seen.set(position.event, [...prior.filter((other) => !dominates(position, other)), position]);
  return true;
}

/** Retain incomparable paths: the shortest route may have exhausted a different member. */
function checkClusterProgress(graph: Graph, contract: Contract, scopes: readonly ScopeSpec[]): void {
  if (!(graph.source.clusters?.length || graph.objective.routes?.some((route) => route.forbid))) {
    return;
  }
  const proofs = new Set([contract.proof, ...(contract.proofAlternatives ?? [])]);
  const queue: Position[] = seedQueue(scopes).map((seed) => ({ ...seed, spent: new Map() }));
  const seen = new Map<string, Position[]>();
  let found = false;
  let witness: string | undefined;
  function advance(rule: Controller, position: Position, exit: Exit): Position | undefined {
    const proposed = actionOf(exit);
    if (proposed === undefined) {
      return position;
    }
    const action = routeAction(graph.objective, proposed);
    if (action === undefined) {
      // A contracted refusal consumes a root step but commits no member request.
      const refusal = refusalFor(graph.objective, proposed);
      if (refusal && position.depth < contract.limit) {
        queue.push({ ...position, event: refusal.event, depth: position.depth + 1 });
      }
      return undefined;
    }
    const next = debit(graph, position, { rule, action });
    if (typeof next === "string") {
      witness ??= next;
      return undefined;
    }
    return next;
  }
  function follow(rule: Controller, position: Position, exit: Exit): void {
    if (exit.kind === "stop") {
      if (exit.disposition === "success" || exit.disposition === "graduated") {
        found ||= proofs.has(position.event);
      }
      return;
    }
    const next = advance(rule, position, exit);
    if (!next || next.depth > contract.limit) {
      return;
    }
    const continuation = enqueueDestinations(queue, next, exit, contract);
    if (continuation) {
      follow(rule, next, continuation);
    }
  }
  function expand(position: Position): void {
    const rule = graph.controllers[position.event];
    if (rule) {
      for (const exit of possibleFromIntent(rule.intent, graph.reducers[position.event], rule.id)) {
        follow(rule, position, exit);
      }
    }
  }
  for (const position of queue) {
    if (found) {
      return;
    }
    if (queue.length > maxPositions) {
      throw new Error(`CLUSTER_BUDGET_UNKNOWN: ${position.event}`);
    }
    if (retain(seen, position)) {
      expand(position);
    }
  }
  if (!found) {
    if (!graph.source.clusters?.length) {
      throw new Error(`UNREACHABLE_PROOF: forbidden route prevents success → ${[...proofs].join(", ")}`);
    }
    throw new Error(`CLUSTER_BUDGET: ${witness ?? "no affordable route"} → ${[...proofs].join(", ")}`);
  }
}

export { checkClusterProgress };
