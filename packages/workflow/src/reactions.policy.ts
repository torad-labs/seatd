import { isRecord } from "./schema.policy.ts";

/** The launcher's contract, supplied independently of the program being checked. */
interface Duty {
  readonly id: string;
  readonly action: string;
  readonly after: readonly string[];
}

interface CheckObjective {
  readonly duties?: readonly Duty[];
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

const maxDuties = 64;

function normalize(duty: Duty): Duty {
  const { id, action, after } = duty;
  if (
    !(
      named(id) &&
      named(action) &&
      Array.isArray(after) &&
      after.every(named) &&
      new Set(after).size === after.length
    )
  ) {
    throw new Error(`Invalid settlement dependency: ${id}`);
  }
  return { id, action, after: after.toSorted() };
}

function ordered(objective: CheckObjective, ids: Set<string>): CheckObjective {
  const { action, timeoutMs, duties } = objective;
  if (duties === undefined) {
    return { action, timeoutMs };
  }
  if (!Array.isArray(duties) || duties.length > maxDuties) {
    throw new Error("Settlement budget exceeded");
  }
  const pending: Duty[] = duties.map(normalize);
  if (new Set(pending.map((d) => d.id)).size !== pending.length) {
    throw new Error("Duplicate rule in settlement");
  }
  const done = new Set<string>();
  const result: Duty[] = [];
  while (pending.length > 0) {
    const next = choose(pending, done);
    if (!next) {
      throw new Error(`Unreachable settlement proof: ${pending.map((d) => d.id).join(", ")}`);
    }
    if (ids.has(next.id) || done.has(next.id)) {
      throw new Error(`Duplicate rule: ${next.id}`);
    }
    result.push(next);
    done.add(next.id);
    pending.splice(pending.indexOf(next), 1);
  }
  return { action, timeoutMs, duties: result };
}

/** Resolve ties by stable identifier, never registration order or host locale. */
function choose(duties: readonly Duty[], done: ReadonlySet<string>): Duty | undefined {
  let selected: Duty | undefined;
  for (const duty of duties) {
    if (
      !done.has(duty.id) &&
      duty.after.every((key) => done.has(key)) &&
      (!selected || duty.id < selected.id)
    ) {
      selected = duty;
    }
  }
  return selected;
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
  return { version: 2, name, subscriptions, bank, objective: ordered(objective, ids) };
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

export type { CheckObjective, Duty, EventName, Outcome, ReactionPlan, Subscription };
export { choose, compileReactions, verifyReactions };
