import { isBindingMode } from "@seatd/protocol/verb-spec";
import { AGENT_TURN_NATIVE_ACTIONS, FORBIDDEN_AGENT_ACTIONS } from "./agent-prompts.policy.ts";
import { actionsOf, checkProviderLostOwnership } from "./capability-actions.policy.ts";
import { pin } from "./endpoint.policy.ts";
import { compareKey } from "./field-schema.policy.ts";
import type { Capability, CheckObjective, Endpoint } from "./program.types.ts";
import { named, reservedAction } from "./requirements.policy.ts";
import { text } from "./schema.policy.ts";

function pinServiceCapability(
  entry: Extract<Capability, { kind: "service" }>,
  timeoutMs: number,
  deps: readonly string[] | undefined,
): Capability {
  const isValidLease = entry.lease === undefined || entry.lease === "request" || entry.lease === "run";
  const isValid =
    isValidLease &&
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
    ...(entry.lease !== undefined && { lease: entry.lease }),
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

function isPermittedPipeAgentAction(endpoint: Endpoint, action: string): boolean {
  if (AGENT_TURN_NATIVE_ACTIONS.has(action)) {
    return true;
  }
  return (
    !FORBIDDEN_AGENT_ACTIONS.has(action) &&
    endpoint.prompts !== undefined &&
    Object.hasOwn(endpoint.prompts, action)
  );
}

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
      if (!isPermittedPipeAgentAction(endpoint, action)) {
        throw new Error(
          `${entry.id}: pipe-agent only permits prompt, steer, cancelTurn, or prompt-lowered domain actions (${action})`,
        );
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

function isValidStreamSourceConfig(entry: Extract<Capability, { kind: "daemon-stream" }>): boolean {
  if (entry.source === "timer") {
    return (
      entry.events.length === 1 &&
      entry.intervalMs !== undefined &&
      Number.isSafeInteger(entry.intervalMs) &&
      entry.intervalMs > 0 &&
      entry.cmd === undefined &&
      entry.cwd === undefined
    );
  }
  if (entry.source === "command") {
    return (
      entry.events.length > 0 &&
      Array.isArray(entry.cmd) &&
      entry.cmd.length > 0 &&
      entry.cmd.every(text) &&
      (entry.cwd === undefined || text(entry.cwd)) &&
      entry.intervalMs === undefined
    );
  }
  return entry.intervalMs === undefined && entry.cmd === undefined && entry.cwd === undefined;
}

function pinStreamCapability(
  entry: Extract<Capability, { kind: "daemon-stream" }>,
  deps: readonly string[] | undefined,
): Capability {
  const isValidBase =
    entry.mode === "observe" &&
    text(entry.source) &&
    Array.isArray(entry.events) &&
    entry.events.every(named) &&
    (entry.scope === undefined || named(entry.scope)) &&
    (entry.keyField === undefined || named(entry.keyField));
  if (!(isValidBase && isValidStreamSourceConfig(entry))) {
    throw new Error(`${entry.id}: invalid stream capability`);
  }
  return {
    id: entry.id,
    kind: "daemon-stream",
    mode: "observe",
    source: entry.source,
    events: entry.events.toSorted(),
    ...(entry.scope !== undefined && { scope: entry.scope }),
    ...(entry.keyField !== undefined && { keyField: entry.keyField }),
    ...(entry.intervalMs !== undefined && { intervalMs: entry.intervalMs }),
    ...(entry.cmd !== undefined && { cmd: [...entry.cmd] }),
    ...(entry.cwd !== undefined && { cwd: entry.cwd }),
    ...(deps !== undefined && { dependsOn: deps }),
  };
}

function pinCapability(entry: Capability, timeoutMs: number): Capability {
  if (!(named(entry.id) && isBindingMode(entry.mode))) {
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
    return pinStreamCapability(entry, deps);
  }
  return pinEndpointCapability(entry, timeoutMs, deps);
}

function collectCapabilityActions(
  cap: Capability,
  qualified: Set<string>,
  unqualifiedCounts: Map<string, number>,
): void {
  for (const action of actionsOf(cap)) {
    if (reservedAction(action)) {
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
  return !reservedAction(action) && (qualified.has(action) || unqualifiedCounts.get(action) === 1);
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
    checkProviderLostOwnership(objective, undefined);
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
  const sorted = pinned.toSorted((left, right) => compareKey(left.id, right.id));
  if (declared !== undefined && declared.length > 0) {
    const pinnedDeclared = declared
      .map((entry) => pinCapability(entry, objective.timeoutMs))
      .toSorted((left, right) => compareKey(left.id, right.id));
    if (JSON.stringify(pinnedDeclared) !== JSON.stringify(sorted)) {
      throw new Error("Declared capabilities do not match the launch objective");
    }
  }
  const required = collectRequiredActions(objective, requests);
  checkAuthorization(callers, required, qualifiedActions, unqualifiedCounts);
  checkProviderLostOwnership(objective, sorted);
  return sorted;
}

export { capsFor };
