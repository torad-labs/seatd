import { expr } from "@seatd/program/expr";
import type {
  CheckObjective,
  CleanupIntent,
  Controller,
  Effect,
  Exit,
  MonitorStateSpec,
  Reducer,
  Route,
  Shape,
  SpecMonitor,
} from "@seatd/program/program";
import { revisionHistory } from "./episode-rules.ts";
import type { LessonSchemaConfig } from "./gym.types.ts";
import { defaultReadsForShape } from "./lesson-grading.policy.ts";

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

function buildObservationReducers(): Reducer[] {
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
      when: "ready",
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
    ...["advanced", "closed"].map((when) => ({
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

function buildInteractiveStepController(
  when: "ready" | "advanced" | "closed",
  options: {
    readonly stepAction: string;
    readonly stepReads: Readonly<Record<string, string>>;
    readonly closeExit: Exit;
    readonly refusedPort: string;
  },
): Controller {
  let intent: Exit = options.closeExit;
  if (when !== "closed") {
    intent = { kind: "request", action: options.stepAction, reads: options.stepReads };
  }
  let readKeys: string[] = [];
  if (intent.kind === "request") {
    readKeys = Object.values(intent.reads);
  }
  return {
    id: `act.${when}`,
    when,
    ...(readKeys.length > 0 && { reads: [...new Set(["validObservation", ...readKeys])] }),
    ...(intent.kind === "request" && { requests: [intent.action] }),
    emits: [options.refusedPort],
    intent: {
      kind: "match",
      branches: [
        { guard: expr.state("validObservation"), intent },
        { intent: { kind: "emit", port: options.refusedPort } },
      ],
    },
  };
}

function resolveInteractiveShapes(
  baseClosedShape: Shape,
  baseObservationShape: Shape,
  options?: { readonly schema?: LessonSchemaConfig },
): {
  readonly entryInput: Shape;
  readonly readyShape: Shape;
  readonly stepInput: Shape;
  readonly stepReads: Readonly<Record<string, string>>;
  readonly advancedShape: Shape;
  readonly closedOutcomeShape: Shape;
} {
  const schema = options?.schema;
  const entryInput: Shape = { subject: "string", ...schema?.input };
  const obs: Shape = { ...schema?.observation, ...baseObservationShape };
  const extraStepInput: Shape = schema?.stepInput ?? {};
  const stepInput: Shape = { subject: "string", ...extraStepInput, ...baseObservationShape };
  const stepReads: Readonly<Record<string, string>> = {
    subject: "subject",
    ...defaultReadsForShape(extraStepInput),
    ...schema?.stepReads,
    epoch: "epoch",
    observationVersion: "observationVersion",
  };
  return {
    entryInput,
    readyShape: { ...obs, goalAlreadyMet: "boolean" },
    stepInput,
    stepReads,
    advancedShape: obs,
    closedOutcomeShape: { ...baseClosedShape, ...schema?.closed, epoch: "string" },
  };
}

function isWorldOnlyEffects(
  worldId: string,
  worldActions: readonly string[],
  options: {
    readonly effects: Readonly<Record<string, Effect>>;
    readonly participantRules?: readonly Controller[];
  },
): boolean {
  for (const effect of Object.values(options.effects)) {
    if (effect.cap !== undefined && effect.cap !== worldId) {
      return false;
    }
  }
  for (const rule of options.participantRules ?? []) {
    for (const action of rule.requests ?? []) {
      if (!worldActions.includes(action)) {
        return false;
      }
    }
  }
  return true;
}

function resolveWorldLessonActions(world: {
  readonly id: string;
  readonly resetAction?: string;
  readonly cleanupAction?: string;
}): {
  readonly resetAction: string;
  readonly cleanup?: CleanupIntent;
  readonly duties?: CheckObjective["duties"];
} {
  const resetAction = world.resetAction ?? "reset";
  const action = world.cleanupAction;
  if (action === undefined) {
    return { resetAction };
  }
  return {
    resetAction,
    cleanup: { action, cap: world.id, reads: { subject: "subject" } },
    duties: [{ id: "cleanup.world", action, after: [] }],
  };
}

function buildInteractiveStepRules(
  participantEvents: ReadonlySet<string>,
  options: {
    readonly stepAction: string;
    readonly stepReads: Readonly<Record<string, string>>;
    readonly closeExit: Exit;
    readonly refusedPort: string;
  },
): readonly Controller[] {
  const stepRules: Controller[] = [];
  for (const when of ["ready", "advanced"] as const) {
    if (!participantEvents.has(when)) {
      stepRules.push(buildInteractiveStepController(when, options));
    }
  }
  stepRules.push(buildInteractiveStepController("closed", options));
  return stepRules;
}

function assertLessonViewPurpose(
  mode: string,
  views: readonly { readonly purpose: string }[] | undefined,
): void {
  if (mode === "evaluate" && views?.some((entry) => entry.purpose === "training")) {
    throw new Error("Evaluation evidence cannot feed training views");
  }
}

function participantPolicyFields(participant: {
  readonly policy?: CheckObjective["policy"];
  readonly policies?: CheckObjective["policies"];
}): Pick<CheckObjective, "policy" | "policies"> {
  return {
    ...(participant.policy !== undefined && { policy: participant.policy }),
    ...(participant.policies !== undefined && { policies: participant.policies }),
  };
}

export {
  activeRoutesFor,
  assertLessonViewPurpose,
  buildInteractiveStepController,
  buildInteractiveStepRules,
  buildObservationReducers,
  isWorldOnlyEffects,
  participantPolicyFields,
  resolveInteractiveShapes,
  resolveWorldLessonActions,
  withRefusalMonitor,
};
