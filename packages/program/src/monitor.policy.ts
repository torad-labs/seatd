import { isStateValue, validateExpr } from "./expr.policy.ts";
import { compareKey } from "./field-schema.policy.ts";
import { checkUnsealedCut } from "./monitor-cut.policy.ts";
import { toTransitions } from "./monitor-runtime.policy.ts";
import type {
  Contract,
  Controller,
  MonitorStateSpec,
  MonitorTransition,
  Shape,
  SpecMonitor,
} from "./program.types.ts";
import { named } from "./requirements.policy.ts";
import { isRecord } from "./schema.policy.ts";

function validateTransition(
  monitor: SpecMonitor,
  transition: MonitorTransition,
  options: { readonly stateNames: ReadonlySet<string>; readonly label: string },
): void {
  if (!options.stateNames.has(transition.to)) {
    throw new Error(`${options.label}: unknown target state ${transition.to}`);
  }
  if (transition.guard !== undefined) {
    validateExpr(transition.guard);
  }
  for (const [patchKey, patchExpr] of Object.entries(transition.patch ?? {})) {
    if (!Object.hasOwn(monitor.state, patchKey)) {
      throw new Error(`${monitor.name}: undeclared monitor state key ${patchKey}`);
    }
    validateExpr(patchExpr);
  }
}

function validateStateOn(
  monitor: SpecMonitor,
  stateName: string,
  options: { readonly stateNames: ReadonlySet<string>; readonly stateSpec: MonitorStateSpec },
): Record<string, readonly MonitorTransition[]> {
  const normalizedOn: Record<string, readonly MonitorTransition[]> = {};
  const entries = Object.entries(options.stateSpec.on ?? {}).toSorted(([a], [b]) => compareKey(a, b));
  for (const [event, raw] of entries) {
    if (!monitor.observes.includes(event) && event !== options.stateSpec.escape) {
      throw new Error(`${monitor.name}.${stateName}: unobserved event ${event}`);
    }
    const transitions = toTransitions(raw);
    if (transitions.length === 0) {
      throw new Error(`${monitor.name}.${stateName}.${event}: empty transitions`);
    }
    for (const transition of transitions) {
      validateTransition(monitor, transition, {
        stateNames: options.stateNames,
        label: `${monitor.name}.${stateName}.${event}`,
      });
    }
    normalizedOn[event] = transitions;
  }
  return normalizedOn;
}

function validateMonitorHeader(monitor: SpecMonitor): Set<string> {
  const isValidShape =
    isRecord(monitor) &&
    named(monitor.name) &&
    Array.isArray(monitor.observes) &&
    monitor.observes.length > 0 &&
    monitor.observes.every(named) &&
    isRecord(monitor.state) &&
    named(monitor.initial) &&
    isRecord(monitor.states);
  if (!isValidShape || new Set(monitor.observes).size !== monitor.observes.length) {
    throw new Error(`Invalid monitor specification: ${monitor.name}`);
  }
  for (const [key, value] of Object.entries(monitor.state)) {
    if (!(named(key) && isStateValue(value))) {
      throw new Error(`${monitor.name}: invalid monitor state ${key}`);
    }
  }
  const stateNames = new Set(Object.keys(monitor.states));
  if (!stateNames.has(monitor.initial)) {
    throw new Error(`${monitor.name}: unknown initial state ${monitor.initial}`);
  }
  if (
    monitor.successStates !== undefined &&
    (!Array.isArray(monitor.successStates) ||
      monitor.successStates.length === 0 ||
      monitor.successStates.some((st) => !stateNames.has(st) || monitor.states[st]?.kind !== "cold"))
  ) {
    throw new Error(`${monitor.name}: invalid successStates`);
  }
  return stateNames;
}

function validateMonitorSpec(monitor: SpecMonitor): SpecMonitor {
  const stateNames = validateMonitorHeader(monitor);
  const normalizedStates: Record<string, MonitorStateSpec> = {};
  for (const stateName of [...stateNames].toSorted(compareKey)) {
    const stateSpec = monitor.states[stateName];
    if (!stateSpec || (stateSpec.kind !== "hot" && stateSpec.kind !== "cold")) {
      throw new Error(`${monitor.name}: invalid state ${stateName}`);
    }
    if (stateSpec.escape !== undefined && !named(stateSpec.escape)) {
      throw new Error(`${monitor.name}.${stateName}: invalid escape event`);
    }
    const normalizedOn = validateStateOn(monitor, stateName, { stateNames, stateSpec });
    normalizedStates[stateName] = {
      kind: stateSpec.kind,
      ...(Object.keys(normalizedOn).length > 0 && { on: normalizedOn }),
      ...(stateSpec.escape !== undefined && { escape: stateSpec.escape }),
    };
  }
  return {
    name: monitor.name,
    observes: monitor.observes.toSorted(compareKey),
    state: monitor.state,
    initial: monitor.initial,
    ...(monitor.successStates !== undefined && {
      successStates: monitor.successStates.toSorted(compareKey),
    }),
    ...(monitor.isSealed !== undefined && { isSealed: monitor.isSealed }),
    states: normalizedStates,
  };
}

function validateMonitors(
  monitors: readonly SpecMonitor[],
  options: {
    readonly roots: readonly string[];
    readonly events: ReadonlyMap<string, Shape>;
    readonly controllers: Readonly<Record<string, Controller>>;
    readonly contract: Contract;
  },
): SpecMonitor[] {
  const byName = new Map<string, SpecMonitor>();
  for (const monitor of monitors) {
    const pinned = validateMonitorSpec(monitor);
    const existing = byName.get(pinned.name);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(pinned)) {
        throw new Error(`Duplicate monitor: ${pinned.name}`);
      }
    } else {
      byName.set(pinned.name, pinned);
    }
  }
  const sorted = [...byName.values()].toSorted((left, right) => compareKey(left.name, right.name));
  checkUnsealedCut(sorted, options);
  return sorted;
}

export { validateMonitorSpec, validateMonitors };
