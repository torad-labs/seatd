import { pin } from "./endpoint.policy.ts";
import type { BindingMode, Capability, CheckObjective, Endpoint } from "./program.types.ts";
import { named, reservedAction } from "./requirements.policy.ts";
import { text } from "./schema.policy.ts";

const BINDING_MODES = new Set<BindingMode>([
  "observe",
  "shared-service",
  "partitioned",
  "exclusive",
  "admin",
]);
type Order = -1 | 0 | 1;
function compareCapId(left: Capability, right: Capability): Order {
  if (left.id < right.id) {
    return -1;
  }
  if (left.id > right.id) {
    return 1;
  }
  return 0;
}

function pinServiceCapability(
  entry: Extract<Capability, { kind: "service" }>,
  timeoutMs: number,
  deps: readonly string[] | undefined,
): Capability {
  const isValid =
    text(entry.revision) &&
    Number.isSafeInteger(entry.capacity) &&
    entry.capacity > 0 &&
    Number.isSafeInteger(entry.queue) &&
    entry.queue >= 0 &&
    Array.isArray(entry.actions) &&
    entry.actions.every(named);
  if (!isValid) {
    throw new Error(`${entry.id}: invalid service capability`);
  }
  let endpoint: Endpoint | undefined;
  if (entry.endpoint !== undefined) {
    endpoint = pin(entry.endpoint, timeoutMs);
    if (endpoint.confinement !== undefined) {
      throw new Error(
        `${entry.id}: use an owned isolated command; shared services cannot enforce a private sandbox`,
      );
    }
    if (!entry.actions.every((action) => endpoint?.actions.includes(action))) {
      throw new Error(`${entry.id}: service endpoint does not provide all declared actions`);
    }
  }
  return {
    id: entry.id,
    kind: "service",
    mode: entry.mode,
    revision: entry.revision,
    ...(entry.serviceId !== undefined && { serviceId: entry.serviceId }),
    ...(entry.namespace !== undefined && { namespace: entry.namespace }),
    ...(entry.snapshot !== undefined && { snapshot: entry.snapshot }),
    capacity: entry.capacity,
    queue: entry.queue,
    actions: entry.actions.toSorted(),
    ...(endpoint !== undefined && { endpoint }),
    ...(deps !== undefined && { dependsOn: deps }),
  };
}

const AGENT_TURN_ACTIONS = new Set<string>(["prompt", "steer", "cancelTurn"]);
const LAUNCHER_CONTROL_ACTIONS = new Set<string>([
  "switchModel",
  "pipeSetModel",
  "desktopSetModel",
  "set_model",
  "set_effort",
  "set_mode",
  "open",
  "adopt",
  "replace",
  "register",
  "launcherTakeover",
  "interrupt_session",
  "stop_carried_task",
  "reply_hook",
  "permission",
  "question",
  "input",
]);

function pinEndpointCapability(
  entry: Extract<Capability, { kind: "pipe-tool" | "pipe-agent" | "terminal" | "transform-wasm" }>,
  timeoutMs: number,
  deps: readonly string[] | undefined,
): Capability {
  const endpoint = pin(entry.endpoint, timeoutMs);
  if (
    entry.kind === "terminal" &&
    (endpoint.confinement !== undefined || endpoint.template.realmPolicy !== undefined)
  ) {
    throw new Error(`${entry.id}: a PTY cannot enforce a sandbox or delegated realm; use a confined command`);
  }
  if (entry.kind === "pipe-agent") {
    for (const action of endpoint.actions) {
      if (reservedAction(action) || LAUNCHER_CONTROL_ACTIONS.has(action) || !AGENT_TURN_ACTIONS.has(action)) {
        throw new Error(`${entry.id}: pipe-agent only permits prompt, steer, or cancelTurn (${action})`);
      }
    }
  }
  return {
    id: entry.id,
    kind: entry.kind,
    mode: entry.mode,
    endpoint,
    ...(deps !== undefined && { dependsOn: deps }),
  };
}

function pinCapability(entry: Capability, timeoutMs: number): Capability {
  if (!(named(entry.id) && BINDING_MODES.has(entry.mode))) {
    throw new Error(`Invalid capability declaration: ${entry.id}`);
  }
  let deps: string[] | undefined;
  if (entry.dependsOn !== undefined) {
    deps = [...new Set(entry.dependsOn)].toSorted();
  }
  if (entry.kind === "service") {
    return pinServiceCapability(entry, timeoutMs, deps);
  }
  if (entry.kind === "daemon-stream") {
    if (
      !(
        entry.mode === "observe" &&
        text(entry.source) &&
        Array.isArray(entry.events) &&
        entry.events.every(named)
      )
    ) {
      throw new Error(`${entry.id}: invalid stream capability`);
    }
    return {
      id: entry.id,
      kind: "daemon-stream",
      mode: "observe",
      source: entry.source,
      events: entry.events.toSorted(),
      ...(deps !== undefined && { dependsOn: deps }),
    };
  }
  return pinEndpointCapability(entry, timeoutMs, deps);
}

function actionsOf(cap: Capability): readonly string[] {
  if (cap.kind === "service") {
    return cap.actions;
  }
  if (cap.kind === "daemon-stream") {
    return [];
  }
  return cap.endpoint.actions;
}

function collectCapabilityActions(
  cap: Capability,
  qualified: Set<string>,
  unqualifiedCounts: Map<string, number>,
): void {
  for (const action of actionsOf(cap)) {
    if (reservedAction(action) || (cap.kind === "pipe-agent" && LAUNCHER_CONTROL_ACTIONS.has(action))) {
      throw new Error(`${cap.id}: reserved capability action ${action}`);
    }
    qualified.add(`${cap.id}.${action}`);
    unqualifiedCounts.set(action, (unqualifiedCounts.get(action) ?? 0) + 1);
  }
}

function isActionAuthorized(
  action: string,
  qualified: ReadonlySet<string>,
  unqualifiedCounts: ReadonlyMap<string, number>,
): boolean {
  if (reservedAction(action)) {
    return false;
  }
  if (qualified.has(action)) {
    const dot = action.indexOf(".");
    const bare = action.slice(dot + 1);
    return !reservedAction(bare);
  }
  return unqualifiedCounts.get(action) === 1;
}

function collectRequiredActions(objective: CheckObjective, requests: ReadonlySet<string>): Set<string> {
  const required = new Set(requests);
  for (const duty of objective.duties ?? []) {
    required.add(duty.action);
  }
  for (const route of objective.routes ?? []) {
    const target = route.redirect ?? route.intercept;
    if (target !== undefined) {
      required.add(target);
    }
  }
  return required;
}

function callerActions(objective: CheckObjective): Set<string> {
  const callers = new Set<string>();
  for (const [name, effect] of Object.entries(objective.contract?.effects ?? {})) {
    if (effect.caller !== undefined) {
      if (
        effect.caller !== true ||
        effect.cap !== undefined ||
        reservedAction(name) ||
        objective.endpoint?.actions.includes(name)
      ) {
        throw new Error(`${name}: invalid caller action ownership`);
      }
      callers.add(name);
    }
  }
  return callers;
}

function checkCallerRoutes(objective: CheckObjective, callers: ReadonlySet<string>): void {
  for (const route of objective.routes ?? []) {
    const target = route.redirect ?? route.intercept;
    if (target !== undefined && callers.has(route.action) !== callers.has(target)) {
      throw new Error(`${route.action}: redirect changes caller ownership`);
    }
  }
  for (const duty of objective.duties ?? []) {
    if (callers.has(duty.action)) {
      throw new Error(`${duty.action}: a caller action cannot be a settlement duty`);
    }
  }
}

function checkAuthorization(
  callers: ReadonlySet<string>,
  required: Iterable<string>,
  qualifiedActions: Set<string>,
  unqualifiedCounts: Map<string, number>,
): void {
  for (const action of callers) {
    if (qualifiedActions.has(action) || unqualifiedCounts.has(action)) {
      throw new Error(`${action}: caller action conflicts with a capability`);
    }
  }
  for (const action of required) {
    if (!(callers.has(action) || isActionAuthorized(action, qualifiedActions, unqualifiedCounts))) {
      throw new Error(`Reserved or missing capability action: ${action}`);
    }
  }
}

/** Validate multi-capability declarations in the objective and verify every requested action is authorized. */
function capsFor(
  objective: CheckObjective,
  requests: ReadonlySet<string>,
  declared?: readonly Capability[],
): Capability[] | undefined {
  const callers = callerActions(objective);
  checkCallerRoutes(objective, callers);
  if (objective.caps === undefined) {
    if (declared !== undefined && declared.length > 0 && objective.endpoint === undefined) {
      throw new Error("Supply capabilities in the independent objective");
    }
    return undefined;
  }
  const ids = new Set<string>();
  const pinned: Capability[] = [];
  const qualifiedActions = new Set<string>();
  const unqualifiedCounts = new Map<string, number>();
  for (const entry of objective.caps) {
    const cap = pinCapability(entry, objective.timeoutMs);
    if (ids.has(cap.id)) {
      throw new Error(`Duplicate capability: ${cap.id}`);
    }
    ids.add(cap.id);
    pinned.push(cap);
    collectCapabilityActions(cap, qualifiedActions, unqualifiedCounts);
  }
  const sorted = pinned.toSorted(compareCapId);
  if (declared !== undefined && declared.length > 0) {
    const pinnedDeclared = declared
      .map((entry) => pinCapability(entry, objective.timeoutMs))
      .toSorted(compareCapId);
    if (JSON.stringify(pinnedDeclared) !== JSON.stringify(sorted)) {
      throw new Error("Declared capabilities do not match the launch objective");
    }
  }
  checkAuthorization(
    callers,
    collectRequiredActions(objective, requests),
    qualifiedActions,
    unqualifiedCounts,
  );
  return sorted;
}

export { capsFor };
