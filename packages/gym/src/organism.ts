import {
  type Binding,
  type Capability,
  type Controller,
  cap,
  type Extension,
  program,
  type Shape,
  type Source,
  scope,
} from "@seatd/program/program";
import { compileProgram, deriveObjective } from "@seatd/program/reactions";
import type {
  OrganismArchitectSpec,
  OrganismConfig,
  OrganismExaminerSpec,
  OrganismGateSpec,
  OrganismPlan,
  OrganismReviewSpec,
} from "./organism.types.ts";
import { buildOrganismExtension, buildParentConstitutionMonitor } from "./organism-constitution.policy.ts";
import { resolveOrganismBudget, withMaskedBinding } from "./organism-envelope.policy.ts";
import { buildReviewReducers } from "./organism-review.policy.ts";
import { buildOrganismRules } from "./organism-rules.policy.ts";
import {
  buildOrganismInitialState,
  buildOrganismReducers,
  type OrganismWiringSpec,
  type ResolvedRoleAction,
} from "./organism-state.policy.ts";
import { trainingReview } from "./review.ts";
import type { TrainingReviewConfig, TrainingReviewUnit } from "./review.types.ts";
import { isPresent } from "./roles.ts";

const LOOP_SETTLED_SHAPE: Shape = {
  childRunId: "string",
  disposition: "string",
  batchStatus: "string",
  success: "number",
  loss: "number",
  valuesJson: "string",
  wakeKey: "string",
};

function isBinding(value: unknown): value is Binding {
  return typeof value === "object" && value !== null && "declaration" in value && "operations" in value;
}

function isTrainingReviewUnit(value: unknown): value is TrainingReviewUnit {
  return typeof value === "object" && value !== null && "capability" in value && "completedEvent" in value;
}

function resolveRoleOperation(
  binding: Binding,
  defaultAction: string,
): ResolvedRoleAction & { readonly outcomeNames: readonly string[] } {
  const opNames = Object.keys(binding.operations);
  let actionName = opNames[0] ?? "";
  if (Object.hasOwn(binding.operations, defaultAction)) {
    actionName = defaultAction;
  }
  const operation = binding.operations[actionName];
  if (!isPresent(actionName) || operation === undefined) {
    throw new Error(`Capability "${binding.id}" must declare action "${defaultAction}"`);
  }
  const outcomeNames = Object.keys(operation.outcomes);
  if (outcomeNames.length === 0) {
    throw new Error(`Capability "${binding.id}.${actionName}" must declare at least one outcome`);
  }
  return {
    binding,
    actionKey: `${binding.id}.${actionName}`,
    inputShape: operation.input,
    outcomes: operation.outcomes,
    outcomeNames,
  };
}

function resolveGateRole(specInput: Binding | OrganismGateSpec): OrganismWiringSpec["gate"] {
  let normalized: OrganismGateSpec;
  if (isBinding(specInput)) {
    normalized = { capability: specInput };
  } else {
    normalized = specInput;
  }
  const resolved = resolveRoleOperation(normalized.capability, normalized.action ?? "check");
  const cleanOutcome = normalized.cleanOutcome ?? resolved.outcomeNames[0] ?? "";
  const stalledOutcome = normalized.stalledOutcome ?? resolved.outcomeNames[1] ?? "";
  if (
    !(Object.hasOwn(resolved.outcomes, cleanOutcome) && Object.hasOwn(resolved.outcomes, stalledOutcome)) ||
    cleanOutcome === stalledOutcome
  ) {
    throw new Error(`Organism fastGate "${resolved.actionKey}" requires distinct clean and stalled outcomes`);
  }
  return { ...resolved, cleanOutcome, stalledOutcome };
}

function resolveArchitectRole(
  specInput: Binding | OrganismArchitectSpec,
  sealedPaths: readonly string[],
): OrganismWiringSpec["architect"] {
  let normalized: OrganismArchitectSpec;
  if (isBinding(specInput)) {
    normalized = { capability: specInput };
  } else {
    normalized = specInput;
  }
  const maskedCap = withMaskedBinding(normalized.capability, sealedPaths);
  const resolved = resolveRoleOperation(maskedCap, normalized.action ?? "synthesize");
  const proposedOutcome = normalized.proposedOutcome ?? resolved.outcomeNames[0] ?? "";
  if (!Object.hasOwn(resolved.outcomes, proposedOutcome)) {
    throw new Error(`Organism architect "${resolved.actionKey}" missing outcome "${proposedOutcome}"`);
  }
  return { ...resolved, proposedOutcome };
}

function resolveExaminerRole(
  specInput: Binding | OrganismExaminerSpec,
): OrganismWiringSpec["examiner"] & { readonly sealedActions: readonly string[] } {
  let normalized: OrganismExaminerSpec;
  if (isBinding(specInput)) {
    normalized = { capability: specInput };
  } else {
    normalized = specInput;
  }
  const resolved = resolveRoleOperation(normalized.capability, normalized.action ?? "certify");
  const certifiedOutcome = normalized.certifiedOutcome ?? resolved.outcomeNames[0] ?? "";
  const certifiedShape = resolved.outcomes[certifiedOutcome];
  if (certifiedShape === undefined || certifiedShape.isPromoted !== "boolean") {
    throw new Error(
      `Organism examiner "${resolved.actionKey}" outcome "${certifiedOutcome}" must declare { isPromoted: "boolean" }`,
    );
  }
  return {
    ...resolved,
    certifiedOutcome,
    sealedActions: [resolved.actionKey, ...(normalized.sealedActions ?? [])],
  };
}

function resolveReviewRole(
  name: string,
  reviewInput: OrganismConfig["review"],
  sealedPaths: readonly string[],
): OrganismWiringSpec["review"] {
  if (reviewInput === undefined) {
    return undefined;
  }
  let unitOrConfig: TrainingReviewConfig | TrainingReviewUnit;
  let skipExpansionVerdicts: readonly string[] = [];
  let shouldSkipOnNoChange = false;
  if ("reviewer" in reviewInput) {
    const specObj: OrganismReviewSpec = reviewInput;
    unitOrConfig = specObj.reviewer;
    skipExpansionVerdicts = specObj.skipExpansionVerdicts ?? [];
    shouldSkipOnNoChange = specObj.shouldSkipOnNoChange ?? false;
  } else {
    unitOrConfig = reviewInput;
  }
  let unit: TrainingReviewUnit;
  if (isTrainingReviewUnit(unitOrConfig)) {
    unit = unitOrConfig;
  } else {
    const mergedSealed = [...new Set([...(unitOrConfig.sealedPaths ?? []), ...sealedPaths])];
    unit = trainingReview(`${name}-reviewer`, {
      ...unitOrConfig,
      ...(mergedSealed.length > 0 && { sealedPaths: mergedSealed }),
    });
  }
  return { unit, skipExpansionVerdicts, shouldSkipOnNoChange };
}

function buildUnhandledOutcomeRules(
  roles: readonly ResolvedRoleAction[],
  explicitRules: readonly Controller[],
): readonly Controller[] {
  const handledEvents = new Set(explicitRules.map((rule) => rule.when));
  return roles.flatMap((role) =>
    Object.keys(role.outcomes)
      .filter((event) => !handledEvents.has(event))
      .map((event): Controller => {
        handledEvents.add(event);
        return {
          id: `fail.${event}`,
          when: event,
          stops: ["failure"],
          intent: { kind: "stop", disposition: "failure" },
        };
      }),
  );
}

function assembleOrganismSource(
  name: string,
  config: OrganismConfig,
  parts: { readonly wiring: OrganismWiringSpec; readonly extension: Extension },
): Source {
  const { wiring, extension } = parts;
  const { budget, branchPort, loopCap, wakeScope, wakeEvent, gate, review, architect, examiner } = wiring;
  const initial = buildOrganismInitialState(config.extraInitial);
  const reducers = [...buildOrganismReducers(wiring)];
  if (review !== undefined) {
    reducers.push(...buildReviewReducers(review));
  }
  if (config.extraReducers !== undefined) {
    reducers.push(...config.extraReducers);
  }
  const explicitRules = [...buildOrganismRules(wiring, initial), ...(config.extraRules ?? [])];
  const rules = [...explicitRules, ...buildUnhandledOutcomeRules([gate, architect, examiner], explicitRules)];
  const hasSkipEmit =
    review !== undefined && (review.skipExpansionVerdicts.length > 0 || review.shouldSkipOnNoChange);
  const parentCaps: (Capability | Binding)[] = [gate.binding, architect.binding, examiner.binding, loopCap];
  if (review !== undefined) {
    parentCaps.push(review.unit.capability);
  }
  if (config.extraCaps !== undefined) {
    parentCaps.push(...config.extraCaps);
  }
  return program({
    name,
    caps: parentCaps,
    scopes: [scope.keyed(wakeScope, { keyField: "wakeKey", policy: "replace-by-key", events: [wakeEvent] })],
    specs: [buildParentConstitutionMonitor(name, examiner.certifiedOutcome), ...(config.extraSpecs ?? [])],
    effects: {
      [branchPort]: {
        input: { proposal: "string", batch: "string" },
        outcomes: { branchDone: { child: "string" }, branchRefused: { reason: "string" } },
      },
    },
    emits: {
      [wakeEvent]: LOOP_SETTLED_SHAPE,
      ...(hasSkipEmit && { reviewExpansionSkipped: {} }),
    },
    extension,
    limit: budget.limit,
    timeoutMs: budget.timeoutMs,
    initial,
    reducers,
    rules,
  });
}

/**
 * Compile a living, multi-day self-improving organism down to a verified Layer-1 `ProgramPlan`:
 * - Fast deterministic gate runs first (contracting to 0 reviewer/architect/child calls on clean eras).
 * - Stalled eras trigger fail-open `trainingReview` (optional) + open-topology `architect` expansion
 *   (`attach` with `isOpenTopology: true` + `cap.subprogram` background loops).
 * - An immutable `isSealed: true` constitution monitor and separate sealed `examiner` gate every graduation.
 */
function organism(name: string, config: OrganismConfig): OrganismPlan {
  if (!(isPresent(name) && isPresent(config.cwd) && config.cwd.startsWith("/"))) {
    throw new Error("Organism requires a non-empty name and absolute cwd");
  }
  const budget = resolveOrganismBudget(config.budget);
  const branchPort = config.branchPort ?? "evolveBranch";
  const loopCapId = config.loopCapId ?? "loops";
  const sealedPaths = config.sealedPaths ?? [];
  const gate = resolveGateRole(config.fastGate);
  const review = resolveReviewRole(name, config.review, sealedPaths);
  const architect = resolveArchitectRole(config.architect, sealedPaths);
  const examiner = resolveExaminerRole(config.examiner);
  const hasSyncSubprogramRun = (config.extraRules ?? []).some((rule) =>
    (rule.requests ?? []).includes(`${loopCapId}.run`),
  );
  let loopActions: readonly ("run" | "spawnLoop" | "cancelLoop")[] = ["spawnLoop", "cancelLoop"];
  if (hasSyncSubprogramRun) {
    loopActions = ["run", "spawnLoop", "cancelLoop"];
  }
  const loopCap = cap.subprogram(loopCapId, { cwd: config.cwd, actions: loopActions });
  const forbiddenCapIds = new Set<string>([architect.binding.id, examiner.binding.id]);
  if (review !== undefined) {
    forbiddenCapIds.add(review.unit.id);
  }
  const extension = buildOrganismExtension(name, config, {
    budget,
    branchPort,
    loopCapId,
    forbiddenCapIds,
    sealedActions: examiner.sealedActions,
  });
  const wiring: OrganismWiringSpec = {
    budget,
    branchPort,
    loopCap,
    hasSyncSubprogramRun,
    wakeScope: `${loopCapId}.wakes`,
    wakeEvent: "loopSettled",
    gate,
    ...(review !== undefined && { review }),
    architect,
    examiner,
  };
  const rawSource = assembleOrganismSource(name, config, { wiring, extension });
  const derived = deriveObjective(rawSource);
  const plan = compileProgram(rawSource, { ...derived, extension });
  return {
    name,
    source: rawSource,
    objective: plan.objective,
    plan,
    ports: { branchPort, loopCapId },
  };
}

export { organism };
