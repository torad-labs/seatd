import { authorContract, governed, policyFor, routesFor } from "./authority.policy.ts";
import { type Admission, type Batch, type Demand, manifest, schedule } from "./batch.policy.ts";
import { capsFor } from "./capabilities.policy.ts";
import { controlFields } from "./control-fields.policy.ts";
import { type ConfinedInput, endpointFor, pinConfined } from "./endpoint.policy.ts";
import { cost } from "./extension.policy.ts";
import { checkMode, deriveObjective as objectiveFor } from "./objective.policy.ts";
import { possibleFromIntent } from "./program-checks.policy.ts";
import { isProofEvent } from "./proof-events.policy.ts";
import { checkWorkspaceWaits } from "./wait.policy.ts";
import { exitsByEvent, firstActions, requireInitialEvidence } from "./startup.policy.ts";
import { indexProgram } from "./program.policy.ts";
import type {
  CheckObjective,
  Controller,
  Endpoint,
  ProgramPlan,
  ScopeSpec,
  Source,
  SpecMonitor,
  Subscription,
} from "./program.types.ts";
import {
  indexReactionRules,
  type PlanExtras,
  PROGRAM_VERSION,
  serialize,
  subscription,
} from "./reactions-serialize.policy.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { isRecord, json } from "./schema.policy.ts";

function confinedEndpoint(input: ConfinedInput): Endpoint {
  return pinConfined(input);
}

function compileReactions(
  name: string,
  rules: readonly Subscription[],
  { objective }: { objective: CheckObjective },
): ProgramPlan {
  const { action, timeoutMs } = objective;
  if (objective.contract || objective.policy !== undefined) {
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
  return serialize(
    { name, subscriptions, bank, objective: pinned },
    { ...(endpoint !== undefined && { endpoint }), ...(caps !== undefined && { caps }) },
    objective,
  );
}

function checkStartIntent(start: Controller["intent"] | undefined, action: string): void {
  if (start === undefined) {
    throw new Error("Unexpected initial action");
  }
  const isAllowed =
    (start.kind === "request" && start.action === action) ||
    start.kind === "emit" ||
    start.kind === "match" ||
    start.kind === "choose" ||
    start.kind === "awakeable" ||
    (start.kind === "attach" && start.port === action);
  if (!isAllowed) {
    throw new Error("Unexpected initial action");
  }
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
  const clusters = objective.clusters ?? source.clusters;
  const scopes = mergeScopes(source, objective);
  return {
    ...(endpoint !== undefined && { endpoint }),
    ...(caps !== undefined && { caps }),
    ...(clusters !== undefined && { clusters }),
    ...(options.specs.length > 0 && { specs: options.specs }),
    ...(scopes.length > 0 && { scopes }),
    ...(source.schemas !== undefined && { schemas: source.schemas }),
  };
}

function deriveObjective(source: Source): CheckObjective {
  return objectiveFor(source);
}
function checkAttachmentPorts(source: Source, objective: CheckObjective): void {
  const ports = new Set(objective.extension?.ports.map((port) => port.id));
  for (const wait of objective.requires ?? []) ports.delete(wait.id);
  const used = new Set<string>();
  for (const rule of source.rules) {
    const reducer = source.reducers.find((item) => item.when === rule.when);
    for (const exit of possibleFromIntent(rule.intent, reducer, rule.id)) {
      if (exit.kind !== "attach") continue;
      if (!ports.has(exit.port) || !rule.attaches?.includes(exit.port))
        throw new Error(rule.id + ": undeclared attachment port " + exit.port);
      const input = objective.contract?.effects[exit.port]?.input;
      const keys = new Set([...Object.keys(exit.reads ?? {}), ...Object.keys(exit.payload ?? {})]);
      if (
        !input ||
        keys.size !== Object.keys(input).length ||
        Object.keys(input).some((key) => !keys.has(key))
      )
        throw new Error(rule.id + ": incompatible attachment payload");
      used.add(exit.port);
    }
  }
  for (const port of ports) if (!used.has(port)) throw new Error(port + ": missing attachment producer");
}
function compileProgram(source: Source, objective: CheckObjective = deriveObjective(source)): ProgramPlan {
  checkMode(source, objective);
  checkAttachmentPorts(source, objective);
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
  const { interests, controllers, reducers, actions, specs } = indexProgram(source, effects, {
    ...(objective.specs !== undefined && { extraSpecs: objective.specs }),
    ...(objective.scopes !== undefined && { extraScopes: objective.scopes }),
    ...(objective.clusters !== undefined && { extraClusters: objective.clusters }),
    ...(objective.caps !== undefined && { extraCaps: objective.caps }),
  });
  checkStartIntent(
    Object.values(controllers).find((rule) => rule.when === "program.started")?.intent,
    action,
  );
  const startup = exitsByEvent(source);
  if (!specs.length) requireInitialEvidence(startup);
  const entries = firstActions(startup);
  if (entries.some((entry) => Object.hasOwn(contract.effects, entry)) && !entries.includes(action))
    throw new Error("Unexpected initial action: " + action + "; expected " + entries.join(" or "));
  if (objective.policy !== undefined) {
    pinned = { ...pinned, policy: policyFor(source, objective.policy) };
  }
  const extras = buildPlanExtras(source, objective, { actions, specs });
  let finalObjective = pinned;
  if (objective.requires) {
    finalObjective = { ...pinned, requires: evidence(objective.requires) };
  }
  return serialize(
    {
      name: source.name,
      initial: source.initial,
      subscriptions: interests,
      bank: controllers,
      reducers,
      objective: finalObjective,
    },
    extras,
    objective,
  );
}

/** Rebuild both indexes from details, with the host's objective, before reserving anything. */
function verifyReactions(value: unknown, objective: CheckObjective): ProgramPlan {
  const managed = objective.endpoint !== undefined;
  if (
    !isRecord(value) ||
    value.version !== PROGRAM_VERSION ||
    Object.hasOwn(value, "endpoint") !== managed ||
    !named(value.name) ||
    !isRecord(value.bank)
  ) {
    throw new Error(
      `Expected a version ${PROGRAM_VERSION} subscription plan; rebuild the workflow with its objective`,
    );
  }
  if (objective.contract) {
    const candidate: ProgramPlan = JSON.parse(JSON.stringify(value));
    const rebuilt = compileProgram(
      {
        name: candidate.name,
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

/** Accept only an independently verified managed template. Composes freely with policy, routes, and extensions. */
function verifyBatch(plan: ProgramPlan, batch: unknown): Batch {
  if (plan.version !== PROGRAM_VERSION || !(plan.endpoint || plan.caps?.length)) {
    throw new Error("Batch admission requires a version 2 managed endpoint plan");
  }
  return manifest(plan.objective, batch);
}

function simulateBatch(plan: ProgramPlan, batch: unknown, demands: readonly Demand[]): Admission[] {
  return schedule(plan.objective, verifyBatch(plan, batch), demands);
}

function linkCost(plan: ProgramPlan): number {
  return cost(plan.objective);
}

/** The port, not the proposal, supplies the objective and the launch authority. */
function verifyLink(parent: ProgramPlan, port: string, child: unknown): ProgramPlan {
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
  BindingMode,
  Capability,
  CheckObjective,
  Choice,
  CleanupIntent,
  ClusterSpec,
  Controller,
  ControllerIntent,
  Duty,
  Endpoint,
  EndpointCatalog,
  EndpointTemplate,
  EventName,
  EvidencePort,
  Exit,
  Extension,
  ExtensionPort,
  Fields,
  MonitorRuntimeState,
  Outcome,
  Policy,
  PolicyMode,
  ProgramPlan,
  ReactionPlan,
  ScopeSpec,
  Source,
  SpecMonitor,
  Subscription,
} from "./program.types.ts";
export {
  compileProgram,
  isProofEvent,
  checkWorkspaceWaits,
  compileReactions,
  confinedEndpoint,
  deriveObjective,
  linkCost,
  simulateBatch,
  verifyBatch,
  verifyLink,
  verifyReactions,
};
