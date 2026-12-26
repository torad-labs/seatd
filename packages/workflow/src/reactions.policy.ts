import { authorContract, governed, policyFor, routesFor } from "./authority.policy.ts";
import { type Admission, type Batch, type Demand, manifest, schedule } from "./batch.policy.ts";
import { endpointFor } from "./endpoint.policy.ts";
import { controlFields, cost, extensionFor } from "./extension.policy.ts";
import { indexProgram } from "./program.policy.ts";
import type {
  CheckObjective,
  Controller,
  Endpoint,
  Extension,
  Fields,
  Reducer,
  Source,
} from "./program.types.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { isRecord, json } from "./schema.policy.ts";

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

interface ProgramData {
  readonly name: string;
  readonly subscriptions: Readonly<Record<string, string>>;
  readonly initial?: Fields;
  readonly reducers?: Readonly<Record<string, Reducer>>;
  readonly bank: Readonly<Record<string, Subscription | Controller>>;
  readonly objective: CheckObjective;
}

const managedVersion = 3;
const attachedVersion = 4;
const governedVersion = 5;

type ReactionPlan = ProgramData &
  (
    | { readonly version: 5; readonly endpoint?: Endpoint }
    | { readonly version: 2; readonly endpoint?: never }
    | { readonly version: 3; readonly endpoint: Endpoint }
    | {
        readonly version: 4;
        readonly endpoint: Endpoint;
        readonly objective: CheckObjective & { readonly extension: Extension };
      }
  );

function serialize(
  details: ProgramData,
  endpoint: Endpoint | undefined,
  original: CheckObjective,
): ReactionPlan {
  if (governed(original)) {
    if (original.extension !== undefined) {
      throw new Error("Policies and action routes require a standalone run");
    }
    if (!endpoint) {
      return { version: governedVersion, ...details };
    }
    return { version: governedVersion, ...details, objective: { ...details.objective, endpoint }, endpoint };
  }
  if (original.extension !== undefined) {
    if (!endpoint) {
      throw new Error("Attachments require a managed endpoint");
    }
    const parent = { ...details.objective, endpoint };
    const objective = { ...parent, extension: extensionFor(parent, original) };
    return { version: attachedVersion, ...details, objective, endpoint };
  }
  if (!endpoint) {
    return { version: 2, ...details };
  }
  return { version: managedVersion, ...details, objective: { ...details.objective, endpoint }, endpoint };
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
  if (objective.contract || objective.policy !== undefined) {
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
  if (objective.requires !== undefined) {
    pinned = { ...pinned, requires: evidence(objective.requires) };
  }
  if (objective.routes !== undefined) {
    pinned = { ...pinned, routes: routesFor(objective, objective.routes) };
  }
  const endpoint = endpointFor(objective, new Set([action]));
  return serialize({ name, subscriptions, bank, objective: pinned }, endpoint, objective);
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
  if (objective.extension !== undefined || governed(objective)) {
    controlFields(source.rules, source.reducers);
  }
  const ids = new Set([...source.rules, ...source.reducers].map((rule) => rule.id));
  let pinned: CheckObjective = { ...ordered(objective, ids), contract };
  if (objective.routes !== undefined) {
    pinned = { ...pinned, routes: routesFor(objective, objective.routes) };
  }
  const effects = authorContract(contract, pinned.routes ?? []);
  const { interests, controllers, reducers, actions } = indexProgram(source, effects);
  const start = Object.values(controllers).find((rule) => rule.when === "program.started")?.intent;
  if (start === undefined || start.kind !== "request" || start.action !== action) {
    throw new Error("Unexpected initial action");
  }
  if (objective.policy !== undefined) {
    pinned = { ...pinned, policy: policyFor(source, objective.policy) };
  }
  const endpoint = endpointFor(objective, actions, source.endpoint);
  const plan = {
    name: source.name,
    initial: source.initial,
    subscriptions: interests,
    bank: controllers,
    reducers,
    objective: pinned,
  } as const;
  if (!objective.requires) {
    return serialize(plan, endpoint, objective);
  }
  const requires = evidence(objective.requires);
  return serialize({ ...plan, objective: { ...pinned, requires } }, endpoint, objective);
}

/** Rebuild both indexes from details, with the host's objective, before reserving anything. */
function verifyReactions(value: unknown, objective: CheckObjective): ReactionPlan {
  const managed = objective.endpoint !== undefined;
  let version = 2;
  if (governed(objective)) {
    version = governedVersion;
  } else if (objective.extension !== undefined) {
    version = attachedVersion;
  } else if (managed) {
    version = managedVersion;
  }
  if (
    !isRecord(value) ||
    value.version !== version ||
    Object.hasOwn(value, "endpoint") !== managed ||
    !named(value.name) ||
    !isRecord(value.bank)
  ) {
    throw new Error(
      `Expected a version ${version} subscription plan; rebuild the workflow with its objective`,
    );
  }
  if (objective.contract) {
    const candidate: ReactionPlan = JSON.parse(JSON.stringify(value));
    const rebuilt = compileProgram(
      {
        name: candidate.name,
        ...(candidate.endpoint && { endpoint: candidate.endpoint }),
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

/** Accept only an independently verified managed template. Items cannot override its scope or authority. */
function verifyBatch(plan: ReactionPlan, batch: unknown): Batch {
  if (plan.version !== managedVersion) {
    throw new Error("Batch admission requires a version 3 endpoint plan");
  }
  return manifest(plan.objective, batch);
}

function simulateBatch(plan: ReactionPlan, batch: unknown, demands: readonly Demand[]): Admission[] {
  return schedule(plan.objective, verifyBatch(plan, batch), demands);
}

function linkCost(plan: ReactionPlan): number {
  return cost(plan.objective);
}

/** The port, not the proposal, supplies the objective and the launch authority. */
function verifyLink(parent: ReactionPlan, port: string, child: unknown): ReactionPlan {
  const verified = verifyReactions(parent, parent.objective);
  const grant = verified.objective.extension?.ports.find((entry) => entry.id === port);
  if (!(grant && json(child, new Set()))) {
    throw new Error("Expected a declared attachment port and a data-only child plan");
  }
  const plan = verifyReactions(child, grant.child);
  if (plan.objective.contract) {
    const rules = Object.values(plan.bank).filter(
      (rule): rule is Controller => typeof rule.intent !== "string",
    );
    controlFields(rules, Object.values(plan.reducers ?? {}));
  }
  return plan;
}

export type { Batch, Ticket } from "./batch.policy.ts";
export type {
  CheckObjective,
  Controller,
  Duty,
  Endpoint,
  EndpointCatalog,
  EndpointTemplate,
  EvidencePort,
  Extension,
  ExtensionPort,
  Fields,
  Policy,
  Source,
} from "./program.types.ts";
export type { EventName, Outcome, ReactionPlan, Subscription };
export {
  compileProgram,
  compileReactions,
  linkCost,
  simulateBatch,
  verifyBatch,
  verifyLink,
  verifyReactions,
};
