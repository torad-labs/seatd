import { routesFor } from "./authority.policy.ts";
import { capsFor } from "./capabilities.policy.ts";
import { union } from "./declarations.policy.ts";
import { endpointFor } from "./endpoint.policy.ts";
import { extensionFor } from "./extension.policy.ts";
import { normalizeShape } from "./field-schema.policy.ts";
import { checkDelegation } from "./objective.policy.ts";
import {
  type Capability,
  type CheckObjective,
  type ClusterSpec,
  type Controller,
  type Endpoint,
  type EventName,
  exits,
  type ProgramData,
  type ProgramPlan,
  type ScopeSpec,
  type Source,
  type SpecMonitor,
  type Subscription,
} from "./program.types.ts";
import { checkProviders } from "./provider-contract.policy.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { isRecord } from "./schema.policy.ts";
import { checkStreamPorts } from "./stream-ports.policy.ts";

const PROGRAM_VERSION = 2 as const;

interface PlanExtras {
  readonly input?: Source["input"];
  readonly endpoint?: Endpoint;
  readonly caps?: readonly Capability[];
  readonly clusters?: readonly ClusterSpec[];
  readonly specs?: readonly SpecMonitor[];
  readonly scopes?: readonly ScopeSpec[];
  readonly schemas?: Source["schemas"];
}

function mergeScopes(source: Source, objective: CheckObjective): ScopeSpec[] {
  const uniqueScopes = new Map<string, ScopeSpec>();
  for (const entry of [...(source.scopes ?? []), ...(objective.scopes ?? [])]) {
    uniqueScopes.set(entry.id, entry);
  }
  return [...uniqueScopes.values()];
}

function buildPlanExtras(
  source: Source,
  objective: CheckObjective,
  options: { readonly actions: ReadonlySet<string>; readonly specs: readonly SpecMonitor[] },
): PlanExtras {
  const endpoint = endpointFor(objective, options.actions, source.endpoint);
  const caps = capsFor(objective, options.actions, source.caps);
  const clusters = union(
    "cluster",
    [...(objective.clusters ?? []), ...(source.clusters ?? [])],
    (cluster) => cluster.name,
  );
  const scopes = mergeScopes(source, objective);
  const input = objective.contract?.input ?? source.input;
  return {
    ...(input !== undefined && { input: normalizeShape(input) }),
    ...(endpoint !== undefined && { endpoint }),
    ...(caps !== undefined && { caps }),
    ...(clusters.length > 0 && { clusters }),
    ...(options.specs.length > 0 && { specs: options.specs }),
    ...(scopes.length > 0 && { scopes }),
    ...(source.schemas !== undefined && { schemas: source.schemas }),
  };
}

/** Single unified ProgramPlan (version: 2) where every feature composes orthogonally. */
function serialize(details: ProgramData, extras: PlanExtras, original: CheckObjective): ProgramPlan {
  const declared: Omit<PlanExtras, "schemas" | "input"> = {
    ...(extras.endpoint !== undefined && { endpoint: extras.endpoint }),
    ...(extras.caps !== undefined && extras.caps.length > 0 && { caps: extras.caps }),
    ...(extras.clusters !== undefined && extras.clusters.length > 0 && { clusters: extras.clusters }),
    ...(extras.specs !== undefined && extras.specs.length > 0 && { specs: extras.specs }),
    ...(extras.scopes !== undefined && extras.scopes.length > 0 && { scopes: extras.scopes }),
  };
  let objective: CheckObjective = { ...details.objective, ...declared };
  checkDelegation(objective);
  if (original.extension !== undefined) {
    const effectEntries = Object.entries(objective.contract?.effects ?? {});
    const isZeroCapOrchestrator =
      objective.contract !== undefined &&
      effectEntries.length > 0 &&
      effectEntries.every(
        ([effectName, effect]) =>
          effect.caller === true || original.extension?.ports.some((port) => port.id === effectName) === true,
      );
    if (!(extras.endpoint || extras.caps?.length || isZeroCapOrchestrator)) {
      throw new Error("Attachments require a managed endpoint or capability");
    }
    objective = { ...objective, extension: extensionFor(objective, original) };
  }
  checkProviders(objective);
  return {
    version: PROGRAM_VERSION,
    ...details,
    ...(extras.input !== undefined && { input: extras.input }),
    objective,
    ...declared,
    ...(extras.schemas !== undefined &&
      Object.keys(extras.schemas).length > 0 && { schemas: extras.schemas }),
  };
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

function indexReactionRules(
  name: string,
  rules: readonly Subscription[],
  action: string,
): {
  readonly bank: Record<string, Subscription>;
  readonly subscriptions: Record<string, "root">;
  readonly ids: Set<string>;
} {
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
  return { bank, subscriptions, ids };
}

function candidateSourceFromPlan(candidate: ProgramPlan, completionFields: Partial<Source>): Source {
  return {
    name: candidate.name,
    ...completionFields,
    ...(candidate.input !== undefined && { input: candidate.input }),
    ...(candidate.endpoint && { endpoint: candidate.endpoint }),
    ...(candidate.caps && { caps: candidate.caps }),
    ...(candidate.clusters && { clusters: candidate.clusters }),
    ...(candidate.specs && { specs: candidate.specs }),
    ...(candidate.scopes && { scopes: candidate.scopes }),
    ...(candidate.schemas && { schemas: candidate.schemas }),
    initial: candidate.initial ?? {},
    rules: Object.values(candidate.bank).filter(
      (rule): rule is Controller => typeof rule.intent !== "string",
    ),
    reducers: Object.values(candidate.reducers ?? {}),
  };
}

function compileReactions(
  name: string,
  rules: readonly Subscription[],
  { objective }: { objective: CheckObjective },
): ProgramPlan {
  const { action, timeoutMs } = objective;
  if (objective.contract || objective.policy !== undefined || objective.policies !== undefined) {
    throw new Error("Use program declarations for custom effects");
  }
  if (!(named(name) && named(action) && Number.isSafeInteger(timeoutMs) && timeoutMs > 0)) {
    throw new Error("Expected a named program, action and finite deadline");
  }
  const { bank, subscriptions, ids } = indexReactionRules(name, rules, action);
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
  const caps = capsFor(objective, new Set([action]));
  checkStreamPorts(objective);
  return serialize(
    { name, subscriptions, bank, objective: pinned },
    { ...(endpoint !== undefined && { endpoint }), ...(caps !== undefined && { caps }) },
    objective,
  );
}

export {
  buildPlanExtras,
  candidateSourceFromPlan,
  compileReactions,
  indexReactionRules,
  PROGRAM_VERSION,
  serialize,
  subscription,
};
