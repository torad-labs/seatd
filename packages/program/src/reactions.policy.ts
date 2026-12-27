/**
 * Pure compilation and independent verification of `ProgramPlan` data.
 *
 * `compileProgram` builds and checks a plan from a lowered `Source` and a `ProgramObjective`.
 * `verifyProgramPlan` (`verifyReactions`) rebuilds candidate JSON against the caller's own
 * objective before any capability, child link or batch slot is admitted.
 */
import { authorContract, governed, policyFor, routesFor } from "./authority.policy.ts";
import { type Admission, type Batch, type Demand, manifest, schedule } from "./batch.policy.ts";
import { capsFor } from "./capabilities.policy.ts";
import { clustersForAction as clusterOwners } from "./cluster-budget.policy.ts";
import { controlFields } from "./control-fields.policy.ts";
import { completion } from "./declarations.policy.ts";
import { type ConfinedInput, endpointFor, pinConfined } from "./endpoint.policy.ts";
import { cost } from "./extension.policy.ts";
import { checkNativeOutcomes } from "./native-outcomes.policy.ts";
import {
  checkAttachmentPorts,
  checkMode,
  checkStartIntent,
  checkStartup,
  deriveObjective as objectiveFor,
} from "./objective.policy.ts";
import { indexProgram } from "./program.policy.ts";
import type {
  CheckObjective,
  Contract,
  Controller,
  Endpoint,
  ProgramPlan,
  Source,
  Subscription,
} from "./program.types.ts";
import { isProofEvent as proofEvent } from "./proof-events.policy.ts";
import {
  buildPlanExtras,
  indexReactionRules,
  PROGRAM_VERSION,
  serialize,
  subscription,
} from "./reactions-serialize.policy.ts";
import { certify, evidence, named, ordered } from "./requirements.policy.ts";
import { isRecord, json } from "./schema.policy.ts";
import { checkStreamPorts } from "./stream-ports.policy.ts";
import { checkWorkspaceWaits as workspaceWaits } from "./wait.policy.ts";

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
  checkStreamPorts(objective);
  return serialize(
    { name, subscriptions, bank, objective: pinned },
    { ...(endpoint !== undefined && { endpoint }), ...(caps !== undefined && { caps }) },
    objective,
  );
}

function deriveObjective(source: Source): CheckObjective {
  return objectiveFor(source);
}
function pinRoutes(source: Source, objective: CheckObjective, contract: Contract): CheckObjective {
  const ids = new Set([...source.rules, ...source.reducers].map((rule) => rule.id));
  let pinned: CheckObjective = { ...ordered(objective, ids), contract };
  if (objective.routes !== undefined || source.routes !== undefined) {
    const routes = objective.routes ?? [];
    for (const route of source.routes ?? []) {
      const target = route.redirect ?? route.intercept;
      if (
        target !== undefined &&
        !routes.some(
          (candidate) =>
            candidate.action === route.action && (candidate.redirect ?? candidate.intercept) === target,
        )
      ) {
        throw new Error(route.action + ": caller objective omits declared redirect to " + target);
      }
      if (
        route.forbid &&
        !routes.some(
          (candidate) =>
            candidate.action === route.action && candidate.forbid && candidate.refusal === route.refusal,
        )
      ) {
        throw new Error(`${route.action}: caller objective omits declared prohibition`);
      }
    }
    pinned = { ...pinned, routes: routesFor({ ...objective, contract }, routes) };
  }
  return pinned;
}

type Purpose = "admission" | "historical-prefix";
function compileProgram(source: Source, objective: CheckObjective = deriveObjective(source)): ProgramPlan {
  return buildProgramPlan(source, objective, "admission");
}
function buildProgramPlan(source: Source, objective: CheckObjective, purpose: Purpose): ProgramPlan {
  checkMode(source, objective);
  checkAttachmentPorts(source, objective);
  const { contract: independent, action, timeoutMs } = objective;
  if (
    !(independent && named(action) && Number.isSafeInteger(timeoutMs)) ||
    timeoutMs < 1 ||
    objective.criterion !== undefined
  ) {
    throw new Error("Invalid program objective");
  }
  const contract = { ...independent, ...completion([independent, source]) };
  if (objective.extension !== undefined || governed(objective)) {
    controlFields(source.rules, source.reducers);
  }
  let pinned = pinRoutes(source, objective, contract);
  const effects = authorContract(contract, pinned.routes ?? []);
  const { interests, controllers, reducers, actions, specs } = indexProgram(source, effects, {
    purpose,
    // ordered() pins the control fields, not objective-only membership.
    objective: { ...pinned, ...(objective.clusters && { clusters: objective.clusters }) },
    ...(objective.specs !== undefined && { extraSpecs: objective.specs }),
    ...(objective.scopes !== undefined && { extraScopes: objective.scopes }),
    ...(objective.caps !== undefined && { extraCaps: objective.caps }),
  });
  checkStartIntent(
    Object.values(controllers).find((rule) => rule.when === "program.started")?.intent,
    action,
  );
  checkStartup(source, contract, { action, hasSpecs: specs.length > 0 });
  if (objective.policy !== undefined) {
    pinned = { ...pinned, policy: policyFor(source, objective.policy) };
  }
  const extras = buildPlanExtras(source, objective, { actions, specs });
  if (purpose === "admission") {
    checkNativeOutcomes({ ...pinned, ...extras });
    checkStreamPorts({ ...objective, ...extras });
  }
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
    const rebuilt = buildProgramPlan(
      {
        name: candidate.name,
        ...completion([candidate.objective?.contract ?? {}]),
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
      purpose,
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

const clustersForAction: typeof clusterOwners = clusterOwners;
const isProofEvent: typeof proofEvent = proofEvent;
const checkWorkspaceWaits: typeof workspaceWaits = workspaceWaits;
const verifyProgramPlan: typeof verifyReactions = verifyReactions;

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
  ProgramMonitor,
  ProgramObjective,
  ProgramPlan,
  ReactionPlan,
  ReactionRule,
  ScopeSpec,
  Source,
  SpecMonitor,
  Subscription,
} from "./program.types.ts";
export {
  checkWorkspaceWaits,
  clustersForAction,
  compileProgram,
  compileReactions,
  confinedEndpoint,
  deriveObjective,
  isProofEvent,
  linkCost,
  simulateBatch,
  verifyBatch,
  verifyHistoricalPrefix,
  verifyLink,
  verifyProgramPlan,
  verifyReactions,
};
