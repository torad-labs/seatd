import { MAX_REQUESTS, type Reducer } from "@seatd/program/program";
import { type Handle, outcome, type Rule, requested } from "./binding.ts";
import { type Flow, flow } from "./exercise-flow.ts";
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
): { visit(event: string): Segment; needsLimit(): boolean } {
  const active = new Map<string, number>();
  let needsLimit = false;
  const known = new Map<string, Segment>();
  function visit(event: string, requests = 0): Segment {
    // A turn bounds apply, but not a request cycle inside the segment.
    const entry = active.get(event);
    if (entry !== undefined && requests > entry) {
      needsLimit = true;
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
        const next = visit(edge.event, requests + cost);
        beforeApply = Math.max(beforeApply, cost + next.beforeApply);
        beforeGrade = Math.max(beforeGrade, cost + next.beforeGrade);
      }
    }
    const result = { beforeApply, beforeGrade };
    active.delete(event);
    known.set(event, result);
    return result;
  }
  return { visit, needsLimit: (): boolean => needsLimit };
}

interface Allowance {
  readonly isInteractive: boolean;
  readonly participantWithGrade?: number | undefined;
}
function requestLimit(
  config: Common,
  rules: readonly (Rule | Reducer)[],
  turns: number,
  { isInteractive, participantWithGrade }: Allowance,
): number {
  const { services = [], builder, world, labels } = config;
  const bindings = [world, ...services];
  if (builder) {
    bindings.push(builder);
  }
  if (!isInteractive) {
    const names = new Set(
      bindings.flatMap((binding) => Object.keys(binding.operations).map((key) => `${binding.id}.${key}`)),
    );
    return Math.max(1, requestSites(rules, names).size) * turns + 2;
  }
  const operations = new Map(Object.entries(world.operations));
  const reset = operations.get("reset");
  const apply = operations.get("apply");
  if (reset === undefined || apply === undefined) {
    throw new Error("Interactive world requires reset and apply");
  }
  const graph = flow([...bindings, labels.examiner], rules);
  const { visit, needsLimit } = segments(graph, `${world.id}.apply`, `${labels.examiner.id}.grade`);
  const first = visit(outcome(reset).name);
  const step = visit(outcome(apply).name);
  const initial = Math.max(0, first.beforeApply);
  const repeat = Math.max(0, step.beforeApply);
  const summary = Math.max(0, step.beforeGrade);
  const required = 1 + initial + turns + (turns - 1) * repeat + summary + 1;
  if (!needsLimit()) {
    return required;
  }
  if (participantWithGrade === undefined || !isPositive(participantWithGrade)) {
    throw new Error("Auxiliary request loops require an explicit participant limit");
  }
  return Math.max(required, participantWithGrade);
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
  let limit = limits.turns + 2;
  if (config) {
    limit = requestLimit(config, rules, limits.turns, allowance);
  }
  if (limit > MAX_REQUESTS) {
    throw new Error(`Episode needs ${limit} requests including reset and grade; maximum is ${MAX_REQUESTS}`);
  }
  return { timeoutMs, limit };
}

export type { Budget, Common, Limits };
export { budget };
