/** Pure compilation (`compileProgram`) and independent verification (`verifyReactions`, `verifyLink`) of `ProgramPlan` data. */
import { authorContract, governed, routesFor } from "./authority.policy.ts";
import { type Batch, manifest } from "./batch.policy.ts";
import { capsFor } from "./capabilities.policy.ts";
import { clustersForAction as clusterOwners } from "./cluster-budget.policy.ts";
import { controlFields } from "./control-fields.policy.ts";
import { completion } from "./declarations.policy.ts";
import { endpointFor, pinConfined } from "./endpoint.policy.ts";
import { cost } from "./extension.policy.ts";
import { normalizeShape } from "./field-schema.policy.ts";
import { checkNativeOutcomes } from "./native-outcomes.policy.ts";
import {
  checkAttachmentPorts,
  checkMode,
  checkStartIntent,
  checkStartup,
  deriveObjective as objectiveFor,
} from "./objective.policy.ts";
import { verifyChildAgainstGrant } from "./open-topology.policy.ts";
import {
  hydrateOpenTopologySource,
  inheritAutoSealedConfinement as inheritMasks,
  mergedOpenSpecs as mergeOpenSpecs,
  parseSourceCandidate,
} from "./open-topology-source.policy.ts";
import { declaredPolicies as listDeclaredPolicies, policiesFor, policyFor } from "./pin-policy.policy.ts";
import { pinRoutes } from "./pin-routes.policy.ts";
import { indexProgram } from "./program.policy.ts";
import type { CheckObjective, ExtensionPort, ProgramPlan, Source, Subscription } from "./program.types.ts";
import { isProofEvent as proofEvent } from "./proof-events.policy.ts";
import {
  buildPlanExtras,
  candidateSourceFromPlan,
  indexReactionRules,
  PROGRAM_VERSION,
  serialize,
  subscription,
} from "./reactions-serialize.policy.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { isRecord } from "./schema.policy.ts";
import { sameShape } from "./schema-match.policy.ts";
import { checkStreamPorts } from "./stream-ports.policy.ts";
import { checkWorkspaceWaits as workspaceWaits } from "./wait.policy.ts";

type Purpose = "admission" | "historical-prefix";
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

const deriveObjective: typeof objectiveFor = objectiveFor;

function compileProgram(source: Source, objective: CheckObjective = deriveObjective(source)): ProgramPlan {
  return buildProgramPlan(source, objective, "admission");
}
function resolveProgramContract(
  source: Source,
  objective: CheckObjective,
): NonNullable<CheckObjective["contract"]> {
  const { contract: independent, action, timeoutMs } = objective;
  if (
    !(independent && named(action) && Number.isSafeInteger(timeoutMs)) ||
    timeoutMs < 1 ||
    objective.criterion !== undefined
  ) {
    throw new Error("Invalid program objective");
  }
  if (
    independent.input !== undefined &&
    source.input !== undefined &&
    !sameShape(independent.input, source.input)
  ) {
    throw new Error("Program input shape differs from independent objective");
  }
  const effectiveInput = independent.input ?? source.input;
  return {
    ...independent,
    ...completion([independent, source]),
    ...(effectiveInput !== undefined && { input: normalizeShape(effectiveInput) }),
  };
}

function finalizeObjectivePolicies(
  source: Source,
  objective: CheckObjective,
  options: { readonly pinned: CheckObjective; readonly extras: ReturnType<typeof buildPlanExtras> },
): CheckObjective {
  let { pinned } = options;
  listDeclaredPolicies(objective);
  const pinOptions = { ...(options.extras.caps !== undefined && { caps: options.extras.caps }) };
  if (objective.policy !== undefined) {
    pinned = { ...pinned, policy: policyFor(source, objective.policy, pinOptions) };
  }
  if (objective.policies !== undefined) {
    pinned = { ...pinned, policies: policiesFor(source, objective.policies, pinOptions) };
  }
  if (objective.requires) {
    return { ...pinned, requires: evidence(objective.requires) };
  }
  return pinned;
}

function buildProgramPlan(source: Source, objective: CheckObjective, purpose: Purpose): ProgramPlan {
  checkMode(source, objective);
  checkAttachmentPorts(source, objective);
  const contract = resolveProgramContract(source, objective);
  if (objective.extension !== undefined || governed(objective)) {
    controlFields(source.rules, source.reducers);
  }
  const pinned = pinRoutes(source, objective, contract);
  const effects = authorContract(contract, pinned.routes ?? []);
  const { interests, controllers, reducers, actions, specs } = indexProgram(source, effects, {
    purpose,
    objective: { ...pinned, ...(objective.clusters && { clusters: objective.clusters }) },
    ...(objective.specs !== undefined && { extraSpecs: objective.specs }),
    ...(objective.scopes !== undefined && { extraScopes: objective.scopes }),
    ...(objective.caps !== undefined && { extraCaps: objective.caps }),
  });
  checkStartIntent(
    Object.values(controllers).find((rule) => rule.when === "program.started")?.intent,
    objective.action,
  );
  checkStartup(source, contract, { action: objective.action, hasSpecs: specs.length > 0 });
  const extras = buildPlanExtras(source, objective, { actions, specs });
  if (purpose === "admission") {
    checkNativeOutcomes({ ...pinned, ...extras });
    checkStreamPorts({ ...objective, ...extras });
  }
  const finalObjective = finalizeObjectivePolicies(source, objective, { pinned, extras });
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
  return rebuild(value, objective, "admission");
}

// Replay only: pinned v2 journal prefixes predate member accounting. All
// canonical indexes and the independent objective still have to match.
function verifyHistoricalPrefix(value: unknown, objective: CheckObjective): void {
  rebuild(value, objective, "historical-prefix");
}
function rebuild(value: unknown, objective: CheckObjective, purpose: Purpose): ProgramPlan {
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
    const source = candidateSourceFromPlan(candidate, completion([candidate.objective?.contract ?? {}]));
    const rebuilt = buildProgramPlan(source, objective, purpose);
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
function linkCost(plan: ProgramPlan): number {
  return cost(plan.objective);
}
function compileOpenTopologySource(rawSource: unknown, grant: ExtensionPort): ProgramPlan {
  const hydrated = hydrateOpenTopologySource(parseSourceCandidate(rawSource), grant);
  const derived = deriveObjective(hydrated);
  return compileProgram(hydrated, derived);
}

/** The port, not the proposal, supplies the authority ceiling and launch envelope. */
function verifyLink(parent: ProgramPlan, port: string, child: unknown): ProgramPlan {
  const verified = verifyReactions(parent, parent.objective);
  return verifyChildAgainstGrant(verified, port, { child, rebuild: verifyReactions });
}

const clustersForAction: typeof clusterOwners = clusterOwners;
const confinedEndpoint: typeof pinConfined = pinConfined;
const declaredPolicies: typeof listDeclaredPolicies = listDeclaredPolicies;
const isProofEvent: typeof proofEvent = proofEvent;
const checkWorkspaceWaits: typeof workspaceWaits = workspaceWaits;
const inheritAutoSealedConfinement: typeof inheritMasks = inheritMasks;
const mergedOpenSpecs: typeof mergeOpenSpecs = mergeOpenSpecs;
const verifyProgramPlan: typeof verifyReactions = verifyReactions;

export type { Batch, Ticket } from "./batch.policy.ts";
export type {
  ActionRetrySpec,
  BindingMode,
  Capability,
  CheckObjective,
  Choice,
  CleanupIntent,
  ClusterSpec,
  Controller,
  ControllerIntent,
  DelayIntent,
  DelayOptions,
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
  PolicyOverride,
  PolicyRunner,
  ProgramMonitor,
  ProgramObjective,
  ProgramPlan,
  ReactionRule,
  ScopeSpec,
  Source,
  SpecMonitor,
  Subscription,
} from "./program.types.ts";
export {
  checkWorkspaceWaits,
  clustersForAction,
  compileOpenTopologySource,
  compileProgram,
  compileReactions,
  confinedEndpoint,
  declaredPolicies,
  deriveObjective,
  inheritAutoSealedConfinement,
  isProofEvent,
  linkCost,
  mergedOpenSpecs,
  verifyBatch,
  verifyHistoricalPrefix,
  verifyLink,
  verifyProgramPlan,
  verifyReactions,
};
