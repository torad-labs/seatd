import { isStateValue, validateExpr } from "./expr.policy.ts";
import { checkUnsealedCut, compareText } from "./monitor-cut.policy.ts";
import { toTransitions } from "./monitor-runtime.policy.ts";
import type { Controller, MonitorStateSpec, MonitorTransition, SpecMonitor } from "./program.types.ts";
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
  const entries = Object.entries(options.stateSpec.on ?? {}).toSorted(([a], [b]) => compareText(a, b));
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
  for (const stateName of [...stateNames].toSorted(compareText)) {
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
    observes: monitor.observes.toSorted(compareText),
    state: monitor.state,
    initial: monitor.initial,
    ...(monitor.successStates !== undefined && {
      successStates: monitor.successStates.toSorted(compareText),
    }),
    ...(monitor.isSealed !== undefined && { isSealed: monitor.isSealed }),
    states: normalizedStates,
  };
}

function enqueueMonitorEdges(
  monitor: SpecMonitor,
  current: string,
  options: {
    readonly producedEvents: ReadonlySet<string>;
    readonly predecessor: Map<string, { from: string; event: string } | null>;
    readonly queue: string[];
  },
): void {
  const stateSpec = monitor.states[current];
  for (const [event, raw] of Object.entries(stateSpec?.on ?? {})) {
    if (options.producedEvents.has(event) || event === stateSpec?.escape) {
      for (const transition of toTransitions(raw)) {
        if (!options.predecessor.has(transition.to)) {
          options.predecessor.set(transition.to, { from: current, event });
          options.queue.push(transition.to);
        }
      }
    }
  }
}

function reachableStates(
  monitor: SpecMonitor,
  producedEvents: ReadonlySet<string>,
): Map<string, { from: string; event: string } | null> {
  const predecessor = new Map<string, { from: string; event: string } | null>([[monitor.initial, null]]);
  const queue: string[] = [monitor.initial];
  for (const current of queue) {
    enqueueMonitorEdges(monitor, current, { producedEvents, predecessor, queue });
  }
  return predecessor;
}

function coldReachableStates(monitor: SpecMonitor, producedEvents: ReadonlySet<string>): Set<string> {
  const canReachCold = new Set<string>();
  for (const [stateName, stateSpec] of Object.entries(monitor.states)) {
    if (stateSpec.kind === "cold") {
      canReachCold.add(stateName);
    }
  }
  let hasChanged = true;
  while (hasChanged) {
    hasChanged = false;
    for (const [stateName, stateSpec] of Object.entries(monitor.states)) {
      const reaches =
        !canReachCold.has(stateName) &&
        ((stateSpec.escape !== undefined && producedEvents.has(stateSpec.escape)) ||
          Object.entries(stateSpec.on ?? {}).some(
            ([event, raw]) =>
              (producedEvents.has(event) || event === stateSpec.escape) &&
              toTransitions(raw).some((t) => canReachCold.has(t.to)),
          ));
      if (reaches) {
        canReachCold.add(stateName);
        hasChanged = true;
      }
    }
  }
  return canReachCold;
}

function formatHotPath(
  predecessor: Map<string, { from: string; event: string } | null>,
  target: string,
): string {
  const path: string[] = [];
  let cursor: string | null = target;
  while (cursor !== null) {
    const prev = predecessor.get(cursor);
    if (prev) {
      path.unshift(`${prev.event} → ${cursor}`);
      cursor = prev.from;
    } else {
      path.unshift(cursor);
      cursor = null;
    }
  }
  return path.join(" → ");
}

/** Check that every reachable hot state has a produced transition path to a cold state. */
function checkHotTrap(monitor: SpecMonitor, producedEvents: ReadonlySet<string>): void {
  const predecessor = reachableStates(monitor, producedEvents);
  const canReachCold = coldReachableStates(monitor, producedEvents);
  for (const reachable of predecessor.keys()) {
    if (monitor.states[reachable]?.kind === "hot" && !canReachCold.has(reachable)) {
      throw new Error(
        `HOT_TRAP: ${monitor.name}: ${formatHotPath(predecessor, reachable)} → no produced path to cold`,
      );
    }
  }
}

function validateMonitors(
  monitors: readonly SpecMonitor[],
  options: {
    readonly producedEvents: ReadonlySet<string>;
    readonly controllers: Readonly<Record<string, Controller>>;
    readonly outcomesByAction: ReadonlyMap<string, readonly string[]>;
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
      checkHotTrap(pinned, options.producedEvents);
      byName.set(pinned.name, pinned);
    }
  }
  const sorted = [...byName.values()].toSorted((left, right) => compareText(left.name, right.name));
  checkUnsealedCut(sorted, options.controllers, options.outcomesByAction);
  return sorted;
}

export { validateMonitors };
