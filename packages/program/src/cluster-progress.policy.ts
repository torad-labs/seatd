import { budgetOwners } from "./cluster-budget.policy.ts";
import { possibleFromIntent } from "./program-checks.policy.ts";
import type { Contract, Controller, Exit, Reducer, ScopeSpec, Source } from "./program-data.types.ts";
import { destinations } from "./proof-events.policy.ts";
import { seedQueue } from "./scopes.policy.ts";

interface Position {
  event: string;
  depth: number;
  spent: ReadonlyMap<string, number>;
}
interface Graph {
  readonly source: Source;
  readonly controllers: Readonly<Record<string, Controller>>;
  readonly reducers: Readonly<Record<string, Reducer>>;
}
const maxPositions = 16_384;

function dominates(a: Position, b: Position): boolean {
  if (a.depth > b.depth) return false;
  for (const [name, count] of a.spent) if (count > (b.spent.get(name) ?? 0)) return false;
  return true;
}

function debit(
  graph: Graph,
  contract: Contract,
  step: { position: Position; rule: Controller; exit: Exit },
): Position | string {
  const { position, rule, exit } = step;
  if (exit.kind !== "request" && exit.kind !== "attach") return position;
  const action = exit.kind === "request" ? exit.action : exit.port;
  const spent = new Map(position.spent);
  const owners = budgetOwners(
    { caps: graph.source.caps, clusters: graph.source.clusters, objective: { contract } },
    action,
    rule.id,
  );
  for (const owner of owners) {
    const count = (spent.get(owner.name) ?? 0) + 1;
    if (count > owner.budget.maxActions)
      return (
        rule.id + " → " + action + " exceeds " + owner.name + " (" + owner.budget.maxActions + " actions)"
      );
    spent.set(owner.name, count);
  }
  return { event: position.event, depth: position.depth + 1, spent };
}

/** Retain incomparable paths: the shortest route may have exhausted a different member. */
function checkClusterProgress(graph: Graph, contract: Contract, scopes: readonly ScopeSpec[]): void {
  if (!graph.source.clusters?.length) return;
  const pending = new Set([contract.proof, ...(contract.proofAlternatives ?? [])]);
  const queue: Position[] = seedQueue(scopes).map((seed) => ({ ...seed, spent: new Map() }));
  const seen = new Map<string, Position[]>();
  let witness: string | undefined;
  function follow(rule: Controller, position: Position, exit: Exit): void {
    if (exit.kind === "stop") {
      if (exit.disposition === "success" || exit.disposition === "graduated") pending.delete(position.event);
      return;
    }
    const next = debit(graph, contract, { position, rule, exit });
    if (typeof next === "string") {
      witness ??= next;
      return;
    }
    if (next.depth > contract.limit) return;
    if (exit.kind === "awakeable") {
      queue.push({ ...next, event: exit.port });
      follow(rule, next, exit.onExpire);
    } else if (exit.kind === "request" && exit.reply) {
      for (const event of Object.keys(contract.effects[exit.action]?.outcomes ?? {})) {
        if (event !== exit.reply.accepted) queue.push({ ...next, event });
      }
      follow(rule, next, exit.reply.wake);
    } else for (const event of destinations([exit], contract)) queue.push({ ...next, event });
  }
  for (const position of queue) {
    if (!pending.size) return;
    if (queue.length > maxPositions) throw new Error("CLUSTER_BUDGET_UNKNOWN: " + position.event);
    const prior = seen.get(position.event) ?? [];
    if (prior.some((other) => dominates(other, position))) continue;
    seen.set(position.event, [...prior.filter((other) => !dominates(position, other)), position]);
    const rule = graph.controllers[position.event];
    if (rule)
      for (const exit of possibleFromIntent(rule.intent, graph.reducers[position.event], rule.id))
        follow(rule, position, exit);
  }
  if (pending.size)
    throw new Error(
      "CLUSTER_BUDGET: " + (witness ?? "no affordable route") + " → " + [...pending].join(", "),
    );
}
export { checkClusterProgress };
