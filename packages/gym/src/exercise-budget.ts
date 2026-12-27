import type { Reducer } from "@seatd/program/program";
import { type Handle, type Rule, requested } from "./binding.ts";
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

function budget(limits: Limits, config?: Common, rules: readonly (Rule | Reducer)[] = []): Budget {
  const groups = durationPattern.exec(limits.duration)?.groups;
  const timeoutMs = Number(groups?.amount) * (milliseconds.get(groups?.unit ?? "") ?? 0);
  if (!(isPositive(timeoutMs) && isPositive(limits.turns))) {
    throw new Error("Expected positive turn and duration bounds");
  }
  // The engine charges requests, not turns. Allow each service call site
  // per turn, separately from reset, apply and the independent grade.
  const services = new Set(
    (config?.services ?? []).flatMap(({ id, operations }) =>
      Object.keys(operations).map((key) => `${id}.${key}`),
    ),
  );
  const calls = rules.filter((rule) => {
    if (!("intent" in rule)) {
      return false;
    }
    const actions = new Set<string>();
    requested(rule.intent, actions);
    return [...actions].some((action) => services.has(action));
  });
  return { timeoutMs, limit: limits.turns * (1 + calls.length) + 2 };
}

export type { Budget, Common, Limits };
export { budget };
