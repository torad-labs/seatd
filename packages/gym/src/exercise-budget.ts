import { MAX_REQUESTS, type Reducer } from "@seatd/program/program";
import { type Handle, outcome, type Rule, requested } from "./binding.ts";
import { type Flow, flow } from "./exercise-flow.ts";
import type { GradingSuite } from "./grading.ts";
import type { CaptureClass, CaptureSpec } from "./gym.types.ts";
import { isPositive } from "./roles.ts";

interface Limits {
  /** Total requests across all attempts, including reset and the independent grade. */
  readonly requests?: number;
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

interface Segment {
  readonly beforeApply: number;
  readonly beforeGrade: number;
}

// A second application ends this segment. Count only continuations that
// actually reach the corresponding boundary, not all syntactic call sites.
function segments(
  graph: Flow,
  apply: string,
  grade: string,
): { visit(event: string): Segment; cycleCost(): number } {
  const active = new Map<string, number>();
  let cycleCost = 0;
  const known = new Map<string, Segment>();
  function visit(event: string): Segment {
    // A back edge is unavailable only relative to the current entry path.
    // In particular a rejected apply can enter the same loop at another node.
    known.clear();
    return walk(event, 0);
  }
  function walk(event: string, requests: number): Segment {
    // A turn bounds apply, but not a request cycle inside the segment.
    const entry = active.get(event);
    if (entry !== undefined && requests > entry) {
      cycleCost = Math.max(cycleCost, requests - entry);
    }
    const prior = known.get(event);
    if (prior) {
      return prior;
    }
    let beforeApply = Number.NEGATIVE_INFINITY;
    let beforeGrade = Number.NEGATIVE_INFINITY;
    active.set(event, requests);
    known.set(event, { beforeApply, beforeGrade });
    for (const edge of graph.get(event) ?? []) {
      if (edge.action === apply) {
        beforeApply = Math.max(beforeApply, 0);
      } else if (edge.action === grade) {
        beforeGrade = Math.max(beforeGrade, 0);
      } else {
        const cost = Number(edge.action !== undefined);
        const next = walk(edge.event, requests + cost);
        beforeApply = Math.max(beforeApply, cost + next.beforeApply);
        beforeGrade = Math.max(beforeGrade, cost + next.beforeGrade);
      }
    }
    const result = { beforeApply, beforeGrade };
    active.delete(event);
    known.set(event, result);
    return result;
  }
  return { visit, cycleCost: (): number => cycleCost };
}

interface Allowance {
  readonly isInteractive: boolean;
  readonly participantWithGrade?: number | undefined;
}
interface Demand {
  readonly required: number;
  readonly retry: number;
}

function episodeDemand(graph: Flow, world: Handle, grade: string, turns: number): Demand {
  const operations = new Map(Object.entries(world.operations));
  const reset = operations.get("reset");
  const apply = operations.get("apply");
  if (reset === undefined || apply === undefined) {
    throw new Error("Interactive world requires reset and apply");
  }
  const { visit, cycleCost } = segments(graph, `${world.id}.apply`, grade);
  const first = visit(outcome(reset).name);
  const success = outcome(apply).name;
  const step = visit(success);
  const initial = Math.max(0, first.beforeApply);
  const repeat = Math.max(0, step.beforeApply);
  let summary = Math.max(0, step.beforeGrade);
  let retry = 0;
  // Only the successful apply receipt advances the turn. A rejected
  // attempt plus the path to its replacement is an independent cycle.
  for (const event of Object.keys(apply.outcomes)) {
    if (event !== success) {
      const failure = visit(event);
      retry = Math.max(retry, 1 + failure.beforeApply);
      summary = Math.max(summary, failure.beforeGrade);
    }
  }
  const full = 1 + initial + turns + (turns - 1) * repeat + summary + 1;
  const early = Object.keys(reset.outcomes).map((event) => 1 + visit(event).beforeGrade + 1);
  return { required: Math.max(full, ...early), retry: Math.max(retry, cycleCost()) };
}

function requestDemand(
  config: Common,
  rules: readonly (Rule | Reducer)[],
  turns: number,
  isInteractive: boolean,
): Demand {
  const { services = [], builder, world, labels } = config;
  const bindings = [world, ...services];
  if (builder) {
    bindings.push(builder);
  }
  if (isInteractive) {
    const graph = flow([...bindings, labels.examiner], rules);
    return episodeDemand(graph, world, `${labels.examiner.id}.grade`, turns);
  }
  const names = new Set(
    bindings.flatMap((binding) => Object.keys(binding.operations).map((key) => `${binding.id}.${key}`)),
  );
  return { required: Math.max(1, requestSites(rules, names).size) * turns + 2, retry: 0 };
}

function requestLimit(demand: Demand, requests: number | undefined, allowance: Allowance): number {
  const { required, retry } = demand;
  const { participantWithGrade } = allowance;
  if (requests !== undefined && (!isPositive(requests) || requests > MAX_REQUESTS)) {
    throw new Error(`Expected limits.requests between 1 and ${MAX_REQUESTS}`);
  }
  if (retry > 0 && requests === undefined && participantWithGrade === undefined) {
    throw new Error("Request loops require limits.requests or an explicit participant limit");
  }
  const minimum = required + retry;
  // The participant limit has already been extended by one for the host
  // grade. Intersect it with the total ceiling, not the no-retry estimate.
  const limit = boundedLimit(demand, requests, participantWithGrade);
  if ((allowance.isInteractive || requests !== undefined) && limit < minimum) {
    throw new Error(`Request limit cannot complete ${minimum} episode requests including grade`);
  }
  if (limit > MAX_REQUESTS) {
    throw new Error(`Episode needs ${limit} requests including reset and grade; maximum is ${MAX_REQUESTS}`);
  }
  return limit;
}

function boundedLimit(
  { required, retry }: Demand,
  requests: number | undefined,
  participantWithGrade: number | undefined,
): number {
  let limit = requests ?? required;
  if (participantWithGrade !== undefined) {
    if (!isPositive(participantWithGrade)) {
      throw new Error("Expected a positive participant limit including the grade");
    }
    if (retry > 0 && requests === undefined) {
      limit = participantWithGrade;
    } else {
      limit = Math.min(limit, participantWithGrade);
    }
  }
  return limit;
}

function budget(
  limits: Limits,
  config?: Common,
  rules: readonly (Rule | Reducer)[] = [],
  allowance: Allowance = { isInteractive: false },
): Budget {
  const groups = durationPattern.exec(limits.duration)?.groups;
  const timeoutMs = Number(groups?.amount) * (milliseconds.get(groups?.unit ?? "") ?? 0);
  if (!(isPositive(timeoutMs) && isPositive(limits.turns))) {
    throw new Error("Expected positive turn and duration bounds");
  }
  let demand = { required: limits.turns + 2, retry: 0 };
  if (config) {
    demand = requestDemand(config, rules, limits.turns, allowance.isInteractive);
  }
  return { timeoutMs, limit: requestLimit(demand, limits.requests, allowance) };
}

export type { Budget, Common, Limits };
export { budget };
