import type { Fields } from "./expr.policy.ts";
import { evalExpr } from "./expr-eval.policy.ts";
import type { MonitorRuntimeState, MonitorTransition, SpecMonitor } from "./program.types.ts";

function isTransitionList(
  entry: MonitorTransition | readonly MonitorTransition[],
): entry is readonly MonitorTransition[] {
  return Array.isArray(entry);
}

function toTransitions(
  entry: string | MonitorTransition | readonly MonitorTransition[],
): readonly MonitorTransition[] {
  if (typeof entry === "string") {
    return [{ to: entry }];
  }
  if (isTransitionList(entry)) {
    return entry;
  }
  return [entry];
}

function isCertified(monitor: SpecMonitor, stateName: string): boolean {
  const stateSpec = monitor.states[stateName];
  if (!stateSpec || stateSpec.kind === "hot") {
    return false;
  }
  if (monitor.successStates !== undefined) {
    return monitor.successStates.includes(stateName);
  }
  return true;
}

function initialMonitors(monitors: readonly SpecMonitor[]): Readonly<Record<string, MonitorRuntimeState>> {
  const result: Record<string, MonitorRuntimeState> = {};
  for (const monitor of monitors) {
    const initialSpec = monitor.states[monitor.initial];
    if (!initialSpec) {
      throw new Error(`Missing initial state ${monitor.initial} for monitor ${monitor.name}`);
    }
    result[monitor.name] = { state: monitor.initial, kind: initialSpec.kind, values: { ...monitor.state } };
  }
  return result;
}

function advanceOneMonitor(
  monitor: SpecMonitor,
  runtime: MonitorRuntimeState,
  options: { readonly event: string; readonly payload: Fields },
): MonitorRuntimeState {
  const raw = monitor.states[runtime.state]?.on?.[options.event];
  if (!raw) {
    return runtime;
  }
  const matched = toTransitions(raw).find(
    (t) =>
      t.guard === undefined || evalExpr(t.guard, { state: runtime.values, event: options.payload }) === true,
  );
  if (!matched) {
    return runtime;
  }
  const targetSpec = monitor.states[matched.to];
  if (!targetSpec) {
    throw new Error(`Unknown monitor state ${matched.to}`);
  }
  const updatedValues: Record<string, Fields[string]> = { ...runtime.values };
  for (const [key, patchExpr] of Object.entries(matched.patch ?? {})) {
    updatedValues[key] = evalExpr(patchExpr, { state: runtime.values, event: options.payload });
  }
  return { state: matched.to, kind: targetSpec.kind, values: Object.freeze(updatedValues) };
}

/** Advance all monitors transactionally (M -> M') reading ONLY monitor-private state and committed event payload. */
function advanceMonitors(
  monitors: readonly SpecMonitor[],
  current: Readonly<Record<string, MonitorRuntimeState>>,
  options: { readonly event: string; readonly payload: Fields },
): Readonly<Record<string, MonitorRuntimeState>> {
  const next: Record<string, MonitorRuntimeState> = { ...current };
  for (const monitor of monitors) {
    const runtime = current[monitor.name];
    if (runtime) {
      next[monitor.name] = advanceOneMonitor(monitor, runtime, options);
    }
  }
  return next;
}

function uncertifiedMonitors(
  monitors: readonly SpecMonitor[],
  runtime: Readonly<Record<string, MonitorRuntimeState>> | undefined,
): readonly string[] {
  const blocked: string[] = [];
  for (const monitor of monitors) {
    const state = runtime?.[monitor.name];
    if (!(state && isCertified(monitor, state.state))) {
      blocked.push(`${monitor.name}(${state?.state ?? "missing"})`);
    }
  }
  return blocked;
}

export { advanceMonitors, initialMonitors, isCertified, toTransitions, uncertifiedMonitors };
