import type { Reducer } from "@seatd/program/program";
import { type Handle, outcome, type Rule, requested } from "./binding.ts";
import type { GradingSuite } from "./grading.ts";
import type { CaptureClass, CaptureSpec } from "./gym.types.ts";
import { isPositive } from "./roles.ts";

interface Limits {
  readonly turns: number;
  readonly duration: string;
}

interface Common {
  readonly world: Handle;
  readonly builder?: Handle;
  readonly services?: readonly Handle[];
  readonly labels: GradingSuite;
  readonly capture?: CaptureSpec | readonly CaptureClass[];
}

interface Budget {
  timeoutMs: number;
  limit: number;
}

const SECOND = 1000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const milliseconds = new Map([
  ["ms", 1],
  ["s", SECOND],
  ["m", MINUTE],
  ["h", HOUR],
]);
const durationPattern = /^(?<amount>[1-9]\d*)(?<unit>ms|s|m|h)$/u;

const MAX_REQUESTS = 64;

function requestSites(rules: readonly (Rule | Reducer)[], names: Set<string>): Set<string> {
  const sites = new Set<string>();
  for (const rule of rules) {
    if ("intent" in rule) {
      const actions = new Set<string>();
      requested(rule.intent, actions);
      if ([...actions].some((action) => names.has(action))) {
        sites.add(rule.when);
      }
    }
  }
  return sites;
}

function requestsPerTurn(config: Common, rules: readonly (Rule | Reducer)[], isInteractive: boolean): number {
  const { services = [], builder, world } = config;
  const auxiliary = new Set<string>();
  const bindings = [...services];
  if (builder) {
    bindings.push(builder);
  }
  for (const binding of bindings) {
    for (const key of Object.keys(binding.operations)) {
      auxiliary.add(`${binding.id}.${key}`);
    }
  }
  const operations = new Map(Object.entries(world.operations));
  const reset = operations.get("reset");
  const apply = operations.get("apply");
  const worldActions = new Set([...operations.keys()].map((key) => `${world.id}.${key}`));
  if (!isInteractive || reset === undefined || apply === undefined) {
    const sites = requestSites(rules, new Set([...auxiliary, ...worldActions]));
    return Math.max(1, sites.size);
  }
  worldActions.delete(`${world.id}.reset`);
  worldActions.delete(`${world.id}.apply`);
  const sites = requestSites(rules, new Set([...auxiliary, ...worldActions]));
  // A turn starts at reset OR at the preceding step, never both.
  const first = sites.delete(outcome(reset).name);
  const later = sites.delete(outcome(apply).name);
  return 1 + sites.size + Number(first || later);
}

function budget(
  limits: Limits,
  config?: Common,
  rules: readonly (Rule | Reducer)[] = [],
  isInteractive = false,
): Budget {
  const groups = durationPattern.exec(limits.duration)?.groups;
  const timeoutMs = Number(groups?.amount) * (milliseconds.get(groups?.unit ?? "") ?? 0);
  if (!(isPositive(timeoutMs) && isPositive(limits.turns))) {
    throw new Error("Expected positive turn and duration bounds");
  }
  let requests = 1;
  if (config) {
    requests = requestsPerTurn(config, rules, isInteractive);
  }
  // An independent request ceiling never renews the episode's turn counter.
  return { timeoutMs, limit: Math.min(MAX_REQUESTS, limits.turns * requests + 2) };
}

export type { Budget, Common, Limits };
export { budget, MAX_REQUESTS };
