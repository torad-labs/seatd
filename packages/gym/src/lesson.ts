import { expr } from "@seatd/program/expr";
import {
  type CheckObjective,
  type CleanupIntent,
  type Controller,
  type Effect,
  type Exit,
  type Fields,
  type MonitorStateSpec,
  on,
  program,
  programAction,
  type Reducer,
  type Route,
  reduce,
  type Shape,
  type Source,
  type SpecMonitor,
  spec,
} from "@seatd/program/program";
import { assertParticipantBoundary } from "./boundary.ts";
import { revisionHistory } from "./episode-rules.ts";
import type { LessonConfig, LessonPlan } from "./gym.types.ts";
import { isPresent } from "./roles.ts";

const closedShape: Shape = { evidence: "string", observationVersion: "string", end: "string" };
const observationShape: Shape = { epoch: "string", observationVersion: "string" };

function startWithCleanup(action: string, cleanup?: CleanupIntent): Controller {
  const begin = programAction(action, { subject: "string" }).from({ subject: "subject" });
  return {
    id: "begin",
    when: "program.started",
    intent: { ...begin, ...(cleanup !== undefined && { onExit: [cleanup] }) },
  };
}

function failOn(when: string): Controller {
  return on({ id: `fail.${when}`, when }, ({ stop }) => stop("failure"));
}

const remember: Reducer = reduce({ id: "pin", when: "program.started" }, { subject: "subject" });
const finish: Controller = on({ id: "complete", when: "closed" }, ({ stop }) => stop("success"));

const refused = "lesson.observationRejected";

function stepController(when: "ready" | "advanced" | "closed"): Controller {
  let intent: Exit = { kind: "stop", disposition: "success" };
  if (when !== "closed") {
    intent = {
      kind: "request",
      action: "step",
      reads: { subject: "subject", epoch: "epoch", observationVersion: "observationVersion" },
    };
  }
  return {
    id: `act.${when}`,
    when,
    emits: [refused],
    intent: {
      kind: "match",
      branches: [
        { guard: expr.state("validObservation"), intent },
        { intent: { kind: "emit", port: refused } },
      ],
    },
  };
}

// The examiner may already have seen "closed" when the revision fence rejects it.
function withRefusal(monitor: SpecMonitor): SpecMonitor {
  let failure = refused;
  while (Object.hasOwn(monitor.states, failure)) {
    failure += ".failed";
  }
  const states: Record<string, MonitorStateSpec> = { [failure]: { kind: "cold" } };
  for (const [key, state] of Object.entries(monitor.states)) {
    states[key] = { ...state, on: { ...state.on, [refused]: failure } };
  }
  return { ...monitor, observes: [...new Set([...monitor.observes, refused])], states };
}

function observations(): Reducer[] {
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

interface LessonBody {
  readonly action: string;
  readonly limit: number;
  readonly initial: Fields;
  readonly reducers: readonly ReturnType<typeof reduce>[];
  readonly baseRules: readonly Controller[];
  readonly effects: Record<string, Effect>;
}

function buildLessonBody(config: LessonConfig, resetAction: string, cleanup?: CleanupIntent): LessonBody {
  const { environment: env, trials: trialPlan, mode } = config;
  if (mode === "native") {
    return {
      action: "episode",
      limit: 1,
      initial: { subject: "" },
      reducers: [remember],
      baseRules: [startWithCleanup("episode", cleanup), finish, failOn("interrupted")],
      effects: {
        episode: {
          cap: env.world.id,
          input: { subject: "string" },
          outcomes: { closed: closedShape, interrupted: {} },
        },
      },
    };
  }
  return interactiveBody(trialPlan.maxSteps, resetAction, env.world.id, cleanup);
}

function interactiveBody(
  maxSteps: number,
  resetAction: string,
  cap?: string,
  cleanup?: CleanupIntent,
): LessonBody {
  return {
    action: resetAction,
    limit: maxSteps + 1,
    initial: {
      subject: "",
      epoch: "",
      observationVersion: "",
      validObservation: false,
      versions: [],
      pages: [],
    },
    reducers: [remember, ...observations()],
    baseRules: [
      startWithCleanup(resetAction, cleanup),
      stepController("ready"),
      stepController("advanced"),
      stepController("closed"),
      failOn(refused),
      failOn("unclean"),
      failOn("interrupted"),
    ],
    effects: {
      [resetAction]: {
        ...(cap !== undefined && { cap }),
        input: { subject: "string" },
        outcomes: { ready: { ...observationShape, goalAlreadyMet: "boolean" }, unclean: {} },
      },
      step: {
        ...(cap !== undefined && { cap }),
        input: { subject: "string", ...observationShape },
        outcomes: {
          advanced: observationShape,
          closed: { ...closedShape, epoch: "string" },
          interrupted: {},
        },
      },
    },
  };
}

function worldActions(world: LessonConfig["environment"]["world"]): {
  resetAction: string;
  cleanup?: CleanupIntent;
  duties?: CheckObjective["duties"];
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

function lessonSource(name: string, config: LessonConfig, body: ReturnType<typeof buildLessonBody>): Source {
  const { environment: env, participantRules = [] } = config;
  assertParticipantBoundary(participantRules, {
    proofEvent: "closed",
    sealedFields: env.examiner.sealedFields,
    sealedActions: env.examiner.sealedActions,
  });
  let { specs } = env;
  if (config.mode !== "native") {
    specs = specs.map(withRefusal);
  }
  return program({
    name,
    clusters: [env.cluster],
    specs,
    initial: body.initial,
    reducers: body.reducers,
    rules: [...body.baseRules, ...participantRules],
  });
}

/** Compose a multi-role Gym lesson lowering directly to a unified ProgramPlan Source + CheckObjective. */
function lesson(name: string, config: LessonConfig): LessonPlan {
  if (!isPresent(name)) {
    throw new Error("Lesson requires a non-empty name");
  }
  const { environment: env, trials: trialPlan, mode } = config;
  if (mode === "evaluate" && config.views?.some((entry) => entry.purpose === "training")) {
    throw new Error("Evaluation evidence cannot feed training views");
  }
  const { cleanup, duties, resetAction } = worldActions(env.world);
  const body = buildLessonBody(config, resetAction, cleanup);
  const activeRoutes = activeRoutesFor(body.effects, env.routes);
  const contract = spec({
    scope: name,
    limit: body.limit,
    proof: "closed",
    effects: body.effects,
    ...(mode !== "native" && { emits: { [refused]: {} } }),
  });
  const source = lessonSource(name, config, body);
  const objective: CheckObjective = {
    action: body.action,
    timeoutMs: trialPlan.timeoutMs,
    endpoint: env.world.endpoint,
    caps: env.caps,
    clusters: [env.cluster],
    ...(source.specs && { specs: source.specs }),
    ...(duties !== undefined && { duties }),
    ...(activeRoutes.length > 0 && { routes: activeRoutes }),
    ...(env.participant.policy !== undefined && { policy: env.participant.policy }),
    contract,
  };
  return {
    mode,
    environment: env,
    source,
    objective,
    batch: {
      ...trialPlan.batch,
      maxActions: trialPlan.batch.slots.length * (body.limit + (duties?.length ?? 0)),
    },
    ...(config.capture !== undefined && { capture: config.capture }),
    labels: config.labels ?? [],
    views: config.views ?? [],
  };
}

export { closedShape, failOn, finish, interactiveBody, lesson, refused, remember, startWithCleanup };
