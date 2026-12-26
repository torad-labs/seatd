import { indexProgram } from "./program.policy.ts";
import type { Contract, Controller, Fields, Reducer, Source } from "./program.types.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { isRecord } from "./schema.policy.ts";

/** The launcher's contract, supplied independently of the program being checked. */
interface Duty {
  readonly id: string;
  readonly action: string;
  readonly after: readonly string[];
}

interface EvidencePort {
  readonly id: string;
  readonly producer: string;
  readonly generation: number;
  readonly after: readonly string[];
  readonly anyOf?: readonly string[];
}

interface Criterion {
  readonly fields: readonly string[];
  readonly limit: number;
}

interface CheckObjective {
  readonly contract?: Contract;
  readonly criterion?: Criterion;
  readonly requires?: readonly EvidencePort[];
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
  readonly subscriptions: Readonly<Record<string, string>>;
  readonly initial?: Fields;
  readonly reducers?: Readonly<Record<string, Reducer>>;
  readonly bank: Readonly<Record<string, Subscription | Controller>>;
  readonly objective: CheckObjective;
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
  if (objective.contract) {
    throw new Error("Use program declarations for custom effects");
  }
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
  let pinned = ordered(objective, ids);
  if (objective.criterion !== undefined) {
    pinned = { ...pinned, criterion: certify(objective.criterion) };
  }
  if (objective.requires === undefined) {
    return { version: 2, name, subscriptions, bank, objective: pinned };
  }
  const requires = evidence(objective.requires);
  return { version: 2, name, subscriptions, bank, objective: { ...pinned, requires } };
}

function compileProgram(source: Source, objective: CheckObjective): ReactionPlan {
  const { contract, action, timeoutMs } = objective;
  if (
    !(contract && named(action) && Number.isSafeInteger(timeoutMs)) ||
    timeoutMs < 1 ||
    objective.criterion !== undefined
  ) {
    throw new Error("Invalid program objective");
  }
  const { interests, controllers, reducers } = indexProgram(source, contract);
  const start = Object.values(controllers).find((rule) => rule.when === "program.started")?.intent;
  if (start === undefined || start.kind !== "request" || start.action !== action) {
    throw new Error("Unexpected initial action");
  }
  const ids = new Set([...source.rules, ...source.reducers].map((rule) => rule.id));
  const pinned: CheckObjective = { ...ordered(objective, ids), contract };
  const plan = {
    version: 2,
    name: source.name,
    initial: source.initial,
    subscriptions: interests,
    bank: controllers,
    reducers,
    objective: pinned,
  } as const;
  if (!objective.requires) {
    return plan;
  }
  return { ...plan, objective: { ...pinned, requires: evidence(objective.requires) } };
}

/** Rebuild both indexes from data, with the host's objective, before reserving anything. */
function verifyReactions(value: unknown, objective: CheckObjective): ReactionPlan {
  if (!(isRecord(value) && value.version === 2 && named(value.name) && isRecord(value.bank))) {
    throw new Error("Expected a version 2 subscription plan; rebuild the workflow");
  }
  if (objective.contract) {
    const candidate: ReactionPlan = JSON.parse(JSON.stringify(value));
    const rebuilt = compileProgram(
      {
        name: candidate.name,
        initial: candidate.initial ?? {},
        rules: Object.values(candidate.bank).filter(
          (rule): rule is Controller => typeof rule.intent !== "string",
        ),
        reducers: Object.values(candidate.reducers ?? {}),
      },
      objective,
    );
    if (JSON.stringify(value) !== JSON.stringify(rebuilt)) {
      throw new Error("Program indexes or objective changed");
    }
    return rebuilt;
  }
  const rules = Object.values(value.bank).map((rule) => subscription(rule, objective.action));
  const plan = compileReactions(value.name, rules, { objective });
  if (JSON.stringify(plan) !== JSON.stringify(value)) {
    throw new Error(`${value.name}: noncanonical bank or changed launch objective`);
  }
  return plan;
}

export type { Controller, Fields, Source } from "./program.types.ts";
export type { CheckObjective, Criterion, Duty, EventName, EvidencePort, Outcome, ReactionPlan, Subscription };
export { compileProgram, compileReactions, verifyReactions };
