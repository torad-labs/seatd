import { isRecord } from "./schema.policy.ts";

/** The launcher's contract, supplied independently of the program being checked. */
interface CheckObjective {
  readonly action: string;
  readonly timeoutMs: number;
}

const exits = {
  "check.passed": "success",
  "check.failed": "failure",
  "check.unknown": "uncertain",
  "check.expired": "expired",
} as const;
type Outcome = keyof typeof exits;
type EventName = "program.started" | Outcome;

interface Subscription {
  readonly id: string;
  readonly when: EventName;
  readonly intent: string;
}

interface ReactionPlan {
  readonly version: 2;
  readonly name: string;
  readonly subscriptions: Readonly<Record<string, "root">>;
  readonly bank: Readonly<Record<string, Subscription>>;
  readonly objective: CheckObjective;
}

const identifier = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;

function named(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}

function eventName(value: unknown): value is EventName {
  return value === "program.started" || (typeof value === "string" && Object.hasOwn(exits, value));
}

/** The restricted language has one request slot, no executable callbacks and no implicit success. */
function subscription(input: unknown, action: string): Subscription {
  if (!(isRecord(input) && named(input.id) && eventName(input.when))) {
    throw new Error("Expected a named check subscription and a known input");
  }
  const { id, when } = input;
  let intent = action;
  if (when !== "program.started") {
    intent = exits[when];
  }
  const fields = 3;
  if (input.intent !== intent || Object.keys(input).length !== fields) {
    throw new Error(`${id} → ${when}: expected ${intent}`);
  }
  return { id, when, intent };
}

function compileReactions(
  name: string,
  rules: readonly Subscription[],
  { objective }: { objective: CheckObjective },
): ReactionPlan {
  const { action, timeoutMs } = objective;
  if (!(named(name) && named(action) && Number.isSafeInteger(timeoutMs) && timeoutMs > 0)) {
    throw new Error("Expected a named program, action and finite deadline");
  }
  const byInput = new Map<string, Subscription>();
  const ids = new Set<string>();
  for (const input of rules) {
    const rule = subscription(input, action);
    if (ids.has(rule.id) || byInput.has(rule.when)) {
      throw new Error(`${name} → ${rule.id}: duplicate rule or ambiguous control for ${rule.when}`);
    }
    ids.add(rule.id);
    byInput.set(rule.when, rule);
  }
  const bank: Record<string, Subscription> = {};
  const subscriptions: Record<string, "root"> = {};
  for (const when of ["program.started", ...Object.keys(exits)]) {
    const rule = byInput.get(when);
    if (!rule) {
      throw new Error(`${name} → program.started → ${action} → ${when}: missing resolution`);
    }
    bank[when] = rule;
    subscriptions[when] = "root";
  }
  return { version: 2, name, subscriptions, bank, objective: { action, timeoutMs } };
}

/** Rebuild both indexes from data, with the host's objective, before reserving anything. */
function verifyReactions(value: unknown, objective: CheckObjective): ReactionPlan {
  if (!(isRecord(value) && value.version === 2 && named(value.name) && isRecord(value.bank))) {
    throw new Error("Expected a version 2 subscription plan; rebuild the workflow");
  }
  const rules = Object.values(value.bank).map((rule) => subscription(rule, objective.action));
  const plan = compileReactions(value.name, rules, { objective });
  if (JSON.stringify(plan) !== JSON.stringify(value)) {
    throw new Error(`${value.name}: noncanonical bank or changed launch objective`);
  }
  return plan;
}

export type { CheckObjective, EventName, Outcome, ReactionPlan, Subscription };
export { compileReactions, verifyReactions };
