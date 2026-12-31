import { expr } from "@seatd/program/expr";
import type { Effect, MonitorStateSpec, Reducer, Route, SpecMonitor } from "@seatd/program/program";
import { revisionHistory } from "./episode-rules.ts";

function withRefusalMonitor(monitor: SpecMonitor, refusedPort: string): SpecMonitor {
  let failure = refusedPort;
  while (Object.hasOwn(monitor.states, failure)) {
    failure += ".failed";
  }
  const states: Record<string, MonitorStateSpec> = { [failure]: { kind: "cold" } };
  for (const [key, state] of Object.entries(monitor.states)) {
    states[key] = { ...state, on: { ...state.on, [refusedPort]: failure } };
  }
  return { ...monitor, observes: [...new Set([...monitor.observes, refusedPort])], states };
}

function findColdFailureSink(monitor: SpecMonitor): string | undefined {
  const successSet = new Set(monitor.successStates ?? []);
  for (const [stateName, stateSpec] of Object.entries(monitor.states)) {
    const hasOutgoing = Object.keys(stateSpec.on ?? {}).length > 0;
    if (
      stateName !== monitor.initial &&
      stateSpec.kind === "cold" &&
      !successSet.has(stateName) &&
      !hasOutgoing
    ) {
      return stateName;
    }
  }
  return undefined;
}

function patchHotStateTransitions(
  state: MonitorStateSpec,
  options: {
    readonly unhandledFailures: readonly string[];
    readonly sinkState: string | undefined;
    readonly shouldWireProof: boolean;
    readonly primarySuccess: string | undefined;
    readonly proofEvent: string;
  },
): MonitorStateSpec {
  const nextOn: Record<string, NonNullable<MonitorStateSpec["on"]>[string]> = { ...state.on };
  for (const failEvent of options.unhandledFailures) {
    if (!Object.hasOwn(nextOn, failEvent) && options.sinkState !== undefined) {
      nextOn[failEvent] = options.sinkState;
    }
  }
  if (
    options.shouldWireProof &&
    options.primarySuccess !== undefined &&
    !Object.hasOwn(nextOn, options.proofEvent)
  ) {
    nextOn[options.proofEvent] = options.primarySuccess;
  }
  return { ...state, on: nextOn };
}

function withLessonMonitorEvents(
  monitor: SpecMonitor,
  options: {
    readonly failureEvents: readonly string[];
    readonly proofEvent: string;
    readonly hasSynthesizedMonitor?: boolean;
  },
): SpecMonitor {
  const unhandledFailures = options.failureEvents.filter(
    (event) =>
      event !== options.proofEvent &&
      Object.values(monitor.states).some(
        (st) => st.kind === "hot" && (st.on === undefined || !Object.hasOwn(st.on, event)),
      ),
  );
  const shouldWireProof =
    options.hasSynthesizedMonitor === true &&
    Object.values(monitor.states).some(
      (st) => st.kind === "hot" && (st.on === undefined || !Object.hasOwn(st.on, options.proofEvent)),
    );
  if (unhandledFailures.length === 0 && !shouldWireProof) {
    return monitor;
  }
  let sinkState = findColdFailureSink(monitor);
  const states: Record<string, MonitorStateSpec> = { ...monitor.states };
  if (sinkState === undefined && unhandledFailures.length > 0) {
    sinkState = "lesson.aborted";
    while (Object.hasOwn(states, sinkState)) {
      sinkState += ".failed";
    }
    states[sinkState] = { kind: "cold" };
  }
  const primarySuccess = monitor.successStates?.[0];
  for (const [key, state] of Object.entries(states)) {
    if (state.kind === "hot") {
      states[key] = patchHotStateTransitions(state, {
        unhandledFailures,
        sinkState,
        shouldWireProof,
        primarySuccess,
        proofEvent: options.proofEvent,
      });
    }
  }
  const extraObserves = [...unhandledFailures];
  if (shouldWireProof) {
    extraObserves.push(options.proofEvent);
  }
  return { ...monitor, observes: [...new Set([...monitor.observes, ...extraObserves])], states };
}

function buildObservationReducers(options?: {
  readonly readyOutcome?: string;
  readonly advancedOutcome?: string;
  readonly closedOutcome?: string;
}): Reducer[] {
  const readyWhen = options?.readyOutcome ?? "ready";
  const advancedWhen = options?.advancedOutcome ?? "advanced";
  const closedWhen = options?.closedOutcome ?? "closed";
  const version = expr.event("observationVersion");
  const fresh = expr.and(
    expr.gt(expr.len(expr.event("epoch")), expr.lit(0)),
    expr.gt(expr.len(version), expr.lit(0)),
  );
  const { seen, historyPatch, revisionPatch } = revisionHistory("versions", "pages");
  const valid = expr.and(
    expr.state("validObservation"),
    fresh,
    expr.eq(expr.state("epoch"), expr.event("epoch")),
    expr.not(seen),
  );
  return [
    {
      id: "baseline",
      when: readyWhen,
      patch: { epoch: "epoch", observationVersion: "observationVersion" },
      compute: {
        versions: expr.array([version]),
        validObservation: expr.and(
          expr.eq(expr.state("epoch"), expr.lit("")),
          fresh,
          expr.eq(expr.event("goalAlreadyMet"), expr.lit(false)),
        ),
      },
    },
    ...[advancedWhen, closedWhen].map((when) => ({
      id: `update.${when}`,
      when,
      patch: { observationVersion: "observationVersion" },
      compute: { validObservation: valid, versions: revisionPatch, pages: historyPatch },
    })),
  ];
}

function activeRoutesFor(effects: Record<string, Effect>, routes: readonly Route[]): Route[] {
  const active: Route[] = [];
  for (const route of routes) {
    if (Object.hasOwn(effects, route.action)) {
      const target = route.redirect ?? route.intercept;
      if (target !== undefined && !Object.hasOwn(effects, target)) {
        const sourceEffect = effects[route.action];
        if (sourceEffect !== undefined) {
          effects[target] = { input: sourceEffect.input, outcomes: sourceEffect.outcomes };
        }
      }
      active.push(route);
    }
  }
  return active;
}

export { activeRoutesFor, buildObservationReducers, withLessonMonitorEvents, withRefusalMonitor };
