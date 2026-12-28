import { controlFields } from "./control-fields.policy.ts";
import { cost } from "./extension.policy.ts";
import { validateMonitorSpec } from "./monitor.policy.ts";
import { requireSubset } from "./objective.policy.ts";
import type {
  Capability,
  CheckObjective,
  Controller,
  Endpoint,
  ExtensionPort,
  ProgramPlan,
  SpecMonitor,
} from "./program.types.ts";
import { isRecord, json } from "./schema.policy.ts";

function isActionPermitted(actions: readonly string[], capId: string | undefined, bare: string): boolean {
  return actions.includes(bare) || (capId !== undefined && actions.includes(`${capId}.${bare}`));
}

function assertSameEndpointShape(
  actual: Endpoint,
  expected: Endpoint,
  options: { readonly allowedActions: readonly string[]; readonly capId?: string },
): void {
  const isIdenticalEnvelope =
    JSON.stringify(actual.template) === JSON.stringify(expected.template) &&
    JSON.stringify(actual.catalog) === JSON.stringify(expected.catalog) &&
    JSON.stringify(actual.confinement ?? null) === JSON.stringify(expected.confinement ?? null) &&
    actual.cleanupMs === expected.cleanupMs;
  if (!isIdenticalEnvelope) {
    throw new Error(`Endpoint ${actual.template.id} differs from port confinement or launch envelope`);
  }
  const hasWidenedAction = actual.actions.some(
    (action) =>
      !(
        expected.actions.includes(action) && isActionPermitted(options.allowedActions, options.capId, action)
      ),
  );
  if (hasWidenedAction) {
    throw new Error(`Endpoint ${actual.template.id} widens granted actions`);
  }
}

function assertServiceWithinEnvelope(
  actual: Extract<Capability, { kind: "service" }>,
  expected: Extract<Capability, { kind: "service" }>,
  allowedActions: readonly string[],
): void {
  const isSameService =
    actual.serviceId === expected.serviceId &&
    actual.revision === expected.revision &&
    actual.capacity === expected.capacity &&
    actual.queue === expected.queue;
  if (!isSameService) {
    throw new Error(`Service capability ${actual.id} alters pinned provider parameters`);
  }
  if (actual.actions.some((bare) => !expected.actions.includes(bare))) {
    throw new Error(`Service capability ${actual.id} widens granted actions`);
  }
  if (actual.endpoint !== undefined || expected.endpoint !== undefined) {
    if (!(actual.endpoint && expected.endpoint)) {
      throw new Error(`Service capability ${actual.id} alters provider endpoint presence`);
    }
    assertSameEndpointShape(
      { ...actual.endpoint, actions: [] },
      { ...expected.endpoint, actions: [] },
      { allowedActions, capId: actual.id },
    );
  }
}

function assertCapabilityWithinEnvelope(
  actual: Capability,
  envelopeCaps: readonly Capability[],
  allowedActions: readonly string[],
): void {
  const expected = envelopeCaps.find((candidate) => candidate.id === actual.id);
  if (!expected || expected.kind !== actual.kind || expected.mode !== actual.mode) {
    throw new Error(`Capability ${actual.id} is outside the port envelope`);
  }
  if (actual.kind === "daemon-stream" && expected.kind === "daemon-stream") {
    if (actual.source !== expected.source || actual.events.some((ev) => !expected.events.includes(ev))) {
      throw new Error(`Stream capability ${actual.id} widens granted events`);
    }
    return;
  }
  if (actual.kind === "service" && expected.kind === "service") {
    assertServiceWithinEnvelope(actual, expected, allowedActions);
    return;
  }
  if (
    actual.kind !== "service" &&
    actual.kind !== "daemon-stream" &&
    expected.kind !== "service" &&
    expected.kind !== "daemon-stream"
  ) {
    if (actual.endpoint.actions.some((bare) => !expected.endpoint.actions.includes(bare))) {
      throw new Error(`Capability ${actual.id} widens granted actions`);
    }
    assertSameEndpointShape(
      { ...actual.endpoint, actions: [] },
      { ...expected.endpoint, actions: [] },
      { allowedActions, capId: actual.id },
    );
  }
}

function assertSealedMonitorsIntact(
  actualSpecs: readonly SpecMonitor[] | undefined,
  envelopeSpecs: readonly SpecMonitor[] | undefined,
): void {
  for (const requiredSpec of envelopeSpecs ?? []) {
    if (requiredSpec.isSealed === true) {
      const normalizedRequired = JSON.stringify(validateMonitorSpec(requiredSpec));
      const found = (actualSpecs ?? []).find((candidate) => candidate.name === requiredSpec.name);
      if (!found || JSON.stringify(validateMonitorSpec(found)) !== normalizedRequired) {
        throw new Error(`Sealed monitor ${requiredSpec.name} cannot be omitted or altered`);
      }
    }
  }
}

function referencedObjectiveActions(goal: CheckObjective): string[] {
  const waits = goal.requires ?? [];
  const nestedPorts = new Set(
    (goal.extension?.ports ?? [])
      .filter((nested) => !waits.some((wait) => wait.id === nested.id))
      .map((nested) => nested.id),
  );
  const actions = new Set<string>();
  if (!nestedPorts.has(goal.action)) {
    actions.add(goal.action);
  }
  for (const effectName of Object.keys(goal.contract?.effects ?? {})) {
    if (!nestedPorts.has(effectName)) {
      actions.add(effectName);
    }
  }
  for (const duty of goal.duties ?? []) {
    actions.add(duty.action);
  }
  return [...actions];
}

function assertActionsPermitted(goal: CheckObjective, allowedActions: readonly string[]): void {
  for (const actionName of referencedObjectiveActions(goal)) {
    if (goal.contract?.effects[actionName]?.caller === true) {
      throw new Error(`Open child cannot introduce caller-owned action ${actionName}`);
    }
    const dot = actionName.indexOf(".");
    let capId: string | undefined;
    let bare = actionName;
    if (dot > 0) {
      capId = actionName.slice(0, dot);
      bare = actionName.slice(dot + 1);
    }
    if (!isActionPermitted(allowedActions, capId, bare)) {
      throw new Error(`Open child requests ungranted action ${actionName}`);
    }
  }
}

function assertNestedPortsWithinEnvelope(
  goal: CheckObjective,
  grant: ExtensionPort,
  parentMode: CheckObjective["mode"],
): void {
  const ceilingRealm = grant.realmPolicy ?? grant.child.realmPolicy;
  for (const nestedPort of goal.extension?.ports ?? []) {
    if (nestedPort.actions.some((act) => !grant.actions.includes(act))) {
      throw new Error(`Nested port ${nestedPort.id} widens granted actions`);
    }
    requireSubset(nestedPort.realmPolicy, ceilingRealm, nestedPort.id);
    const narrowedGrant: ExtensionPort = {
      ...grant,
      id: nestedPort.id,
      actions: nestedPort.actions,
      ...(nestedPort.realmPolicy !== undefined && { realmPolicy: nestedPort.realmPolicy }),
    };
    assertObjectiveWithinEnvelope(nestedPort.child, narrowedGrant, parentMode);
  }
}

function assertModeAndPolicyEnvelope(
  goal: CheckObjective,
  grant: ExtensionPort,
  parentMode: CheckObjective["mode"],
): void {
  if ((parentMode ?? "autonomous") === "autonomous" && (goal.mode ?? "autonomous") !== "autonomous") {
    throw new Error(`${grant.id}: UNBOUNDED_PARK: cannot await ${goal.mode} termination`);
  }
  if (
    grant.child.policy !== undefined &&
    JSON.stringify(goal.policy ?? null) !== JSON.stringify(grant.child.policy)
  ) {
    throw new Error("Open child cannot alter pinned port policy");
  }
  if (
    grant.child.routes !== undefined &&
    JSON.stringify(goal.routes ?? null) !== JSON.stringify(grant.child.routes)
  ) {
    throw new Error("Open child cannot alter pinned port routes");
  }
}

function assertBudgetAndDepthEnvelope(goal: CheckObjective, grant: ExtensionPort): void {
  const totalCost = cost(goal) + (goal.extension?.maxActions ?? 0);
  const ceilingCost = cost(grant.child) + (grant.child.extension?.maxActions ?? 0);
  if (goal.timeoutMs > grant.child.timeoutMs || totalCost > ceilingCost) {
    throw new Error("Open child exceeds port action or time budget envelope");
  }
  if ((goal.extension?.maxDepth ?? 0) > (grant.child.extension?.maxDepth ?? 0)) {
    throw new Error("Open child exceeds port extension depth envelope");
  }
}

function assertObjectiveWithinEnvelope(
  goal: CheckObjective,
  grant: ExtensionPort,
  parentMode: CheckObjective["mode"],
): void {
  assertModeAndPolicyEnvelope(goal, grant, parentMode);
  assertSealedMonitorsIntact(goal.specs, grant.child.specs);
  assertBudgetAndDepthEnvelope(goal, grant);
  assertActionsPermitted(goal, grant.actions);
  if (goal.endpoint !== undefined) {
    if (!grant.child.endpoint) {
      throw new Error("Open child declares ungranted primary endpoint");
    }
    assertSameEndpointShape(goal.endpoint, grant.child.endpoint, { allowedActions: grant.actions });
  }
  for (const cap of goal.caps ?? []) {
    assertCapabilityWithinEnvelope(cap, grant.child.caps ?? [], grant.actions);
  }
  assertNestedPortsWithinEnvelope(goal, grant, parentMode);
}

function verifyChildAgainstGrant(
  verifiedParent: ProgramPlan,
  portName: string,
  options: {
    readonly child: unknown;
    rebuild(candidate: unknown, objective: CheckObjective): ProgramPlan;
  },
): ProgramPlan {
  const grant = verifiedParent.objective.extension?.ports.find((entry) => entry.id === portName);
  if (!(grant && json(options.child, new Set()))) {
    throw new Error("Expected a declared attachment port and a data-only child plan");
  }
  let targetObjective = grant.child;
  if (grant.isOpenTopology === true) {
    if (!(isRecord(options.child) && isRecord(options.child.objective))) {
      throw new Error("Expected a compiled version 2 child plan with its derived objective");
    }
    targetObjective = JSON.parse(JSON.stringify(options.child.objective));
  }
  const plan = options.rebuild(options.child, targetObjective);
  if (grant.isOpenTopology === true) {
    assertObjectiveWithinEnvelope(plan.objective, grant, verifiedParent.objective.mode);
  }
  if (plan.objective.contract) {
    const rules = Object.values(plan.bank).filter(
      (rule): rule is Controller => typeof rule.intent !== "string",
    );
    controlFields(rules, Object.values(plan.reducers ?? {}));
  }
  return plan;
}

export { assertObjectiveWithinEnvelope, verifyChildAgainstGrant };
