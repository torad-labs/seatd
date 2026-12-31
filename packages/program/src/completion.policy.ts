import { possibleFromIntent, withExpiryRoutes } from "./program-checks.policy.ts";
import type { Contract, Controller, Exit, Reducer, ScopeSpec } from "./program-data.types.ts";
import { destinations, isSuccessfulStop } from "./proof-events.policy.ts";
import { seedQueue } from "./scopes.policy.ts";

interface RouteBank {
  readonly controllers: Readonly<Record<string, Controller>>;
  readonly reducers: Readonly<Record<string, Reducer>>;
}
interface Receipt {
  readonly action: string;
  readonly outcome: string;
}

function withoutReceipt(exit: Exit, receipt: Receipt, spec: Contract): string[] {
  if (exit.kind === "awakeable") {
    if (exit.isTimer === true) {
      return withoutReceipt(exit.onExpire, receipt, spec);
    }
    return [exit.port, ...withoutReceipt(exit.onExpire, receipt, spec)];
  }
  if (exit.kind !== "request") {
    return destinations([exit], spec);
  }
  const outcomes = Object.keys(spec.effects[exit.action]?.outcomes ?? {});
  const remaining = outcomes.filter(
    (outcome) => exit.action !== receipt.action || outcome !== receipt.outcome,
  );
  if (!exit.reply) {
    return remaining;
  }
  const { accepted, wake } = exit.reply;
  if (!remaining.includes(accepted)) {
    return remaining;
  }
  return [...remaining.filter((outcome) => outcome !== accepted), ...withoutReceipt(wake, receipt, spec)];
}

function shortestGap(
  bank: RouteBank,
  spec: Contract,
  receipt: Receipt,
  roots: readonly string[],
): string[] | undefined {
  const queue = roots.map((event) => [event]);
  const seen = new Set<string>();
  function follow(event: string, trace: string[]): string[] | undefined {
    const rule = bank.controllers[event];
    if (!rule) {
      return;
    }
    for (const exit of possibleFromIntent(rule.intent, bank.reducers[event], rule.id)) {
      const terminal = withExpiryRoutes(exit).find(isSuccessfulStop);
      if (terminal) {
        return [...trace, `stop(${terminal.disposition})`];
      }
      for (const next of withoutReceipt(exit, receipt, spec)) {
        queue.push([...trace, next]);
      }
    }
  }
  for (const trace of queue) {
    const event = trace.at(-1);
    if (event !== undefined && !seen.has(event)) {
      seen.add(event);
      const result = follow(event, trace);
      if (result) {
        return result;
      }
    }
  }
}

/** Attribute the counterexample to the edge that left the receipt-producing subgraph. */
function bypassRule(
  bank: RouteBank,
  spec: Contract,
  receipt: Receipt,
  trace: readonly string[],
): string | undefined {
  const producers = new Set<string>();
  const incoming = new Map<string, Set<string>>();
  for (const rule of Object.values(bank.controllers)) {
    for (const exit of possibleFromIntent(rule.intent, bank.reducers[rule.when], rule.id)) {
      if (exit.kind === "request" && exit.action === receipt.action) {
        producers.add(rule.when);
      }
      for (const event of destinations([exit], spec)) {
        const prior = incoming.get(event) ?? new Set<string>();
        prior.add(rule.when);
        incoming.set(event, prior);
      }
    }
  }
  const event = lastProducer(producers, incoming, trace);
  if (event !== undefined) {
    const next = trace[trace.lastIndexOf(event) + 1];
    // The request was made. Its unsuccessful outcome is not the bypass:
    // attribute accepting that outcome to the handler that chose success.
    if (next !== undefined && spec.effects[receipt.action]?.outcomes[next] !== undefined) {
      return bank.controllers[next]?.id;
    }
    return bank.controllers[event]?.id;
  }
}

function lastProducer(
  producers: Set<string>,
  incoming: ReadonlyMap<string, Set<string>>,
  trace: readonly string[],
): string | undefined {
  for (const event of producers) {
    for (const prior of incoming.get(event) ?? []) {
      producers.add(prior);
    }
  }
  return trace.findLast((event) => producers.has(event)) ?? trace[0];
}

/** Remove one trusted receipt edge at a time. Any remaining path to success is a counterexample. */
function checkCompletion(bank: RouteBank, spec: Contract, scopes: readonly ScopeSpec[]): void {
  if (!spec.requiredReceipts) {
    return;
  }
  const roots = seedQueue(scopes).map((seed) => seed.event);
  for (const receipt of spec.requiredReceipts) {
    const path = shortestGap(bank, spec, receipt, roots);
    if (path) {
      const diagnostic = new Error(
        `MISSING_RECEIPT: ${path.join(" → ")} requires ${receipt.action} → ${receipt.outcome}`,
      );
      throw Object.assign(diagnostic, { ruleId: bypassRule(bank, spec, receipt, path) });
    }
  }
}

export { checkCompletion };
