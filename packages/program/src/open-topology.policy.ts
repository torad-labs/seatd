import { controlFields } from "./control-fields.policy.ts";
import { validateMonitorSpec } from "./monitor.policy.ts";
import { requireSubset } from "./objective.policy.ts";
import { assertOpenTopologyBounds } from "./open-topology-bounds.policy.ts";
import type {
  Capability,
  CheckObjective,
  Controller,
  Endpoint,
  ExtensionPort,
  ProgramPlan,
} from "./program.types.ts";
import { isRecord, json } from "./schema.policy.ts";
import { isSubprogramCapability } from "./subprogram-binding.policy.ts";

function isActionPermitted(actions: readonly string[], capId: string | undefined, bare: string): boolean {
  return actions.includes(bare) || (capId !== undefined && actions.includes(`${capId}.${bare}`));
}

function assertSameEnvelope(actual: Endpoint, expected: Endpoint): void {
  const isIdenticalEnvelope =
    JSON.stringify(actual.template) === JSON.stringify(expected.template) &&
    JSON.stringify(actual.catalog) === JSON.stringify(expected.catalog) &&
    JSON.stringify(actual.confinement ?? null) === JSON.stringify(expected.confinement ?? null) &&
    actual.cleanupMs === expected.cleanupMs;
  if (!isIdenticalEnvelope) {
    throw new Error(`Endpoint ${actual.template.id} differs from port confinement or launch envelope`);
  }
}

function resolveGrantedPrimaryEndpoint(
  actual: Endpoint,
  grant: ExtensionPort,
): { readonly expected: Endpoint | undefined; readonly capId: string | undefined } {
  if (grant.child.endpoint !== undefined) {
    return { expected: grant.child.endpoint, capId: undefined };
  }
  for (const entry of grant.child.caps ?? []) {
    if (entry.kind !== "service" && entry.kind !== "daemon-stream" && entry.id === actual.template.id) {
      return { expected: entry.endpoint, capId: entry.id };
    }
  }
  return { expected: undefined, capId: undefined };
}

function assertEndpointWithinGrant(actual: Endpoint, grant: ExtensionPort): void {
  const { expected, capId } = resolveGrantedPrimaryEndpoint(actual, grant);
  if (!expected) {
    throw new Error("Open child declares ungranted primary endpoint");
  }
  assertSameEnvelope(actual, expected);
  const hasUngranted = actual.actions.some(
    (action) => !(expected.actions.includes(action) && isActionPermitted(grant.actions, capId, action)),
  );
  if (hasUngranted) {
    throw new Error(`Endpoint ${actual.template.id} widens granted actions`);
  }
}

function assertServiceWithinEnvelope(
  actual: Extract<Capability, { kind: "service" }>,
  expected: Extract<Capability, { kind: "service" }>,
): void {
  const isSameService =
    actual.serviceId === expected.serviceId &&
    actual.revision === expected.revision &&
    actual.capacity === expected.capacity &&
    actual.queue === expected.queue &&
    (actual.lease ?? "run") === (expected.lease ?? "run");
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
    assertSameEnvelope(actual.endpoint, expected.endpoint);
  }
}

function assertStreamWithinEnvelope(
  actual: Extract<Capability, { kind: "daemon-stream" }>,
  expected: Extract<Capability, { kind: "daemon-stream" }>,
): void {
  const isSameCmd =
    actual.cmd?.length === expected.cmd?.length &&
    (actual.cmd ?? []).every((arg, index) => arg === expected.cmd?.[index]);
  const isSameTarget = actual.scope === expected.scope && actual.keyField === expected.keyField;
  const isSameSource =
    actual.source === expected.source &&
    actual.cwd === expected.cwd &&
    actual.intervalMs === expected.intervalMs;
  if (!(isSameCmd && isSameSource && isSameTarget)) {
    throw new Error(`Stream capability ${actual.id} alters pinned stream parameters`);
  }
  if (actual.events.some((ev) => !expected.events.includes(ev))) {
    throw new Error(`Stream capability ${actual.id} widens granted events`);
  }
}

function assertCapabilityWithinEnvelope(actual: Capability, envelopeCaps: readonly Capability[]): void {
  const expected = envelopeCaps.find((candidate) => candidate.id === actual.id);
  if (!expected || expected.kind !== actual.kind || expected.mode !== actual.mode) {
    throw new Error(`Capability ${actual.id} is outside the port envelope`);
  }
  if (actual.kind === "daemon-stream" && expected.kind === "daemon-stream") {
    assertStreamWithinEnvelope(actual, expected);
    return;
  }
  if (actual.kind === "service" && expected.kind === "service") {
    assertServiceWithinEnvelope(actual, expected);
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
    assertSameEnvelope(actual.endpoint, expected.endpoint);
  }
}

function assertSealedMonitorsIntact(actual: CheckObjective["specs"], pinned: CheckObjective["specs"]): void {
  for (const requiredSpec of pinned ?? []) {
    if (requiredSpec.isSealed === true) {
      const normalizedRequired = JSON.stringify(validateMonitorSpec(requiredSpec));
      const found = (actual ?? []).find((candidate) => candidate.name === requiredSpec.name);
      if (!found || JSON.stringify(validateMonitorSpec(found)) !== normalizedRequired) {
        throw new Error(`Sealed monitor ${requiredSpec.name} cannot be omitted or altered`);
      }
    }
  }
}

function referencedObjectiveActions(goal: CheckObjective): string[] {
  const waits = goal.requires ?? [];
  const subprogramIds = new Set((goal.caps ?? []).filter(isSubprogramCapability).map((cap) => cap.id));
  const nestedPorts = new Set(
    (goal.extension?.ports ?? [])
      .filter((nested) => !(waits.some((wait) => wait.id === nested.id) || subprogramIds.has(nested.id)))
      .map((nested) => nested.id),
  );
  const effects = Object.keys(goal.contract?.effects ?? {});
  const own = [goal.action, ...effects].filter((id) => !nestedPorts.has(id));
  return [...new Set([...own, ...(goal.duties ?? []).map((duty) => duty.action)])];
}

function inferGoalCapId(goal: CheckObjective, bare: string): string | undefined {
  if (goal.endpoint?.actions.includes(bare) === true) {
    return goal.endpoint.template.id;
  }
  for (const cap of goal.caps ?? []) {
    if (cap.kind === "service" && cap.actions.includes(bare)) {
      return cap.id;
    }
    if (cap.kind !== "service" && cap.kind !== "daemon-stream" && cap.endpoint.actions.includes(bare)) {
      return cap.id;
    }
  }
  return undefined;
}

function assertActionsPermitted(goal: CheckObjective, allowedActions: readonly string[]): void {
  for (const actionName of referencedObjectiveActions(goal)) {
    const effect = goal.contract?.effects[actionName];
    if (effect?.caller === true) {
      throw new Error(`Open child cannot introduce caller-owned action ${actionName}`);
    }
    const dot = actionName.indexOf(".");
    let capId = effect?.cap;
    let bare = actionName;
    if (dot > 0) {
      capId = actionName.slice(0, dot);
      bare = actionName.slice(dot + 1);
    }
    capId ??= inferGoalCapId(goal, bare);
    if (!isActionPermitted(allowedActions, capId, bare)) {
      throw new Error(`Open child requests ungranted action ${actionName}`);
    }
  }
}

const TRAILING_SLASHES = /\/+$/u;

function isDeniedPathCovered(requiredPath: string, actualPaths: readonly string[]): boolean {
  return actualPaths.some(
    (entry) => entry === requiredPath || requiredPath.startsWith(`${entry.replace(TRAILING_SLASHES, "")}/`),
  );
}

function assertNestedPortDeniedPaths(
  nestedPort: ExtensionPort,
  requiredDenied: readonly string[],
): readonly string[] | undefined {
  const actual = nestedPort.deniedPaths ?? [];
  for (const requiredPath of requiredDenied) {
    if (!isDeniedPathCovered(requiredPath, actual)) {
      throw new Error(`Nested port ${nestedPort.id} drops inherited deniedPath ${requiredPath}`);
    }
  }
  const combined = [...new Set([...requiredDenied, ...actual])].toSorted();
  if (combined.length === 0) {
    return undefined;
  }
  return combined;
}

function assertNestedPortsWithinEnvelope(
  goal: CheckObjective,
  grant: ExtensionPort,
  parentMode: CheckObjective["mode"],
): void {
  const ceilingRealm = grant.realmPolicy ?? grant.child.realmPolicy;
  const envelopePorts = grant.child.extension?.ports ?? [];
  for (const nestedPort of goal.extension?.ports ?? []) {
    const pinnedPort = envelopePorts.find((entry) => entry.id === nestedPort.id);
    const parentPortGrant = pinnedPort ?? grant;
    const hasWidenedPortAction = nestedPort.actions.some(
      (act) => !(grant.actions.includes(act) && parentPortGrant.actions.includes(act)),
    );
    if (hasWidenedPortAction) {
      throw new Error(`Nested port ${nestedPort.id} widens granted actions`);
    }
    if (nestedPort.isOpenTopology === true && parentPortGrant.isOpenTopology !== true) {
      throw new Error(`Nested port ${nestedPort.id} cannot enable ungranted open topology`);
    }
    const requiredDenied = [...(grant.deniedPaths ?? []), ...(parentPortGrant.deniedPaths ?? [])];
    const effectiveDenied = assertNestedPortDeniedPaths(nestedPort, requiredDenied);
    const portCeilingRealm = pinnedPort?.realmPolicy ?? pinnedPort?.child.realmPolicy ?? ceilingRealm;
    requireSubset(nestedPort.realmPolicy, portCeilingRealm, nestedPort.id);
    const narrowedGrant: ExtensionPort = {
      ...parentPortGrant,
      id: nestedPort.id,
      actions: nestedPort.actions,
      ...(nestedPort.realmPolicy !== undefined && { realmPolicy: nestedPort.realmPolicy }),
      ...(effectiveDenied !== undefined && { deniedPaths: effectiveDenied }),
    };
    assertObjectiveWithinEnvelope(nestedPort.child, narrowedGrant, parentMode);
  }
}

function assertObjectiveWithinEnvelope(
  goal: CheckObjective,
  grant: ExtensionPort,
  parentMode: CheckObjective["mode"],
): void {
  assertOpenTopologyBounds(goal, grant, { parentMode });
  assertSealedMonitorsIntact(goal.specs, grant.child.specs);
  assertActionsPermitted(goal, grant.actions);
  if (goal.endpoint !== undefined) {
    assertEndpointWithinGrant(goal.endpoint, grant);
  }
  for (const cap of goal.caps ?? []) {
    assertCapabilityWithinEnvelope(cap, grant.child.caps ?? []);
  }
  assertNestedPortsWithinEnvelope(goal, grant, parentMode);
}

function verifyChildAgainstGrant(
  verifiedParent: ProgramPlan,
  portName: string,
  options: { readonly child: unknown; rebuild(candidate: unknown, objective: CheckObjective): ProgramPlan },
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

export { verifyChildAgainstGrant };
