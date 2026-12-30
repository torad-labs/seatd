import {
  type CheckObjective,
  type CleanupIntent,
  type Controller,
  type Effect,
  type Exit,
  type Fields,
  program,
  programAction,
  type Reducer,
  reduce,
  type Shape,
  type Source,
  spec,
} from "@seatd/program/program";
import { assertParticipantBoundary, assertParticipantReducersBoundary } from "./boundary.ts";
import type { LessonConfig, LessonPlan, LessonSchemaConfig } from "./gym.types.ts";
import {
  assertNoHarnessEventOverrides,
  defaultReadsForShape,
  fenceParticipantStepRules,
  mergeLessonReducers,
  type ResolvedLessonGrading,
  resolveLessonGrading,
} from "./lesson-grading.policy.ts";
import {
  activeRoutesFor,
  buildInteractiveStepRules,
  buildObservationReducers,
  isWorldOnlyEffects,
  resolveInteractiveShapes,
  resolveWorldLessonActions,
  withRefusalMonitor,
} from "./lesson-schema.policy.ts";
import { isPresent } from "./roles.ts";

const closedShape: Shape = { evidence: "string", observationVersion: "string", end: "string" };
const observationShape: Shape = { epoch: "string", observationVersion: "string" };

function startWithCleanup(
  action: string,
  cleanup?: CleanupIntent,
  options?: { readonly inputShape?: Shape },
): Controller {
  const inputShape = options?.inputShape ?? { subject: "string" };
  const begin = programAction(action, inputShape).from(defaultReadsForShape(inputShape));
  return {
    id: "begin",
    when: "program.started",
    intent: { ...begin, ...(cleanup !== undefined && { onExit: [cleanup] }) },
  };
}

function failOn(when: string): Controller {
  return { id: `fail.${when}`, when, intent: { kind: "stop", disposition: "failure" } };
}

const remember: Reducer = reduce({ id: "pin", when: "program.started" }, { subject: "subject" });
const finish: Controller = {
  id: "complete",
  when: "closed",
  intent: { kind: "stop", disposition: "success" },
};
const refused = "lesson.observationRejected";

interface LessonBody {
  readonly action: string;
  readonly proof: string;
  readonly limit: number;
  readonly initial: Fields;
  readonly reducers: readonly ReturnType<typeof reduce>[];
  readonly baseRules: readonly Controller[];
  readonly effects: Record<string, Effect>;
}

interface InteractiveBodyOptions {
  readonly cap?: string;
  readonly cleanup?: CleanupIntent;
  readonly stepAction?: string;
  readonly schema?: LessonSchemaConfig;
  readonly grading?: ResolvedLessonGrading;
  readonly participantEvents?: ReadonlySet<string>;
}

function interactiveBody(
  maxSteps: number,
  resetAction: string,
  options?: InteractiveBodyOptions,
): LessonBody {
  const cap = options?.cap;
  const stepAction = options?.stepAction ?? "step";
  const shapes = resolveInteractiveShapes(closedShape, observationShape, {
    ...(options?.schema !== undefined && { schema: options.schema }),
  });
  const closeExit: Exit = options?.grading?.closeExit ?? { kind: "stop", disposition: "success" };
  const stepRules = buildInteractiveStepRules(options?.participantEvents ?? new Set(), {
    stepAction,
    stepReads: shapes.stepReads,
    closeExit,
    refusedPort: refused,
  });
  return {
    action: resetAction,
    proof: options?.grading?.proof ?? "closed",
    limit: maxSteps + 1 + (options?.grading?.extraBudget ?? 0),
    initial: {
      subject: "",
      epoch: "",
      observationVersion: "",
      validObservation: false,
      versions: [],
      pages: [],
    },
    reducers: [remember, ...buildObservationReducers()],
    baseRules: [
      startWithCleanup(resetAction, options?.cleanup, { inputShape: shapes.entryInput }),
      ...stepRules,
      ...(options?.grading?.extraRules ?? []),
      failOn(refused),
      failOn("unclean"),
      failOn("interrupted"),
    ],
    effects: {
      [resetAction]: {
        ...(cap !== undefined && { cap }),
        input: shapes.entryInput,
        outcomes: { ready: shapes.readyShape, unclean: {} },
      },
      [stepAction]: {
        ...(cap !== undefined && { cap }),
        input: shapes.stepInput,
        outcomes: { advanced: shapes.advancedShape, closed: shapes.closedOutcomeShape, interrupted: {} },
      },
      ...options?.grading?.extraEffects,
    },
  };
}

function buildNativeCloseRule(config: LessonConfig, grading: ResolvedLessonGrading): Controller {
  if (config.grading === undefined) {
    return finish;
  }
  const isReq = grading.closeExit.kind === "request";
  return {
    id: "complete",
    when: "closed",
    ...(isReq && { reads: Object.values(grading.closeExit.reads), requests: [grading.closeExit.action] }),
    intent: grading.closeExit,
  };
}

function buildNativeLessonBody(
  config: LessonConfig,
  options: { readonly cleanup?: CleanupIntent; readonly grading: ResolvedLessonGrading },
): LessonBody {
  const { environment: env, schema } = config;
  const episodeAction = env.world.episodeAction ?? "episode";
  const entryInput: Shape = { subject: "string", ...schema?.input };
  const outcomes = { closed: { ...closedShape, ...schema?.closed }, interrupted: {} };
  return {
    action: episodeAction,
    proof: options.grading.proof,
    limit: 1 + options.grading.extraBudget,
    initial: { subject: "" },
    reducers: [remember],
    baseRules: [
      startWithCleanup(episodeAction, options.cleanup, { inputShape: entryInput }),
      buildNativeCloseRule(config, options.grading),
      ...options.grading.extraRules,
      failOn("interrupted"),
    ],
    effects: {
      [episodeAction]: { cap: env.world.id, input: entryInput, outcomes },
      ...options.grading.extraEffects,
    },
  };
}

function buildLessonBody(
  config: LessonConfig,
  resetAction: string,
  options: { readonly cleanup?: CleanupIntent; readonly grading: ResolvedLessonGrading },
): LessonBody {
  const { environment: env, trials: trialPlan, mode, schema } = config;
  if (mode === "native") {
    return buildNativeLessonBody(config, options);
  }
  const participantEvents = new Set((config.participantRules ?? []).map((rule) => rule.when));
  return interactiveBody(trialPlan.maxSteps, resetAction, {
    cap: env.world.id,
    ...(options.cleanup !== undefined && { cleanup: options.cleanup }),
    ...(env.world.stepAction !== undefined && { stepAction: env.world.stepAction }),
    ...(schema !== undefined && { schema }),
    grading: options.grading,
    participantEvents,
  });
}

function lessonSource(
  name: string,
  config: LessonConfig,
  parts: { readonly body: LessonBody; readonly grading: ResolvedLessonGrading },
): Source {
  const { body, grading } = parts;
  const { environment: env, participantRules = [], participantReducers = [] } = config;
  const reservedEvents = new Set([
    "program.started",
    "closed",
    refused,
    "unclean",
    "interrupted",
    ...grading.reservedEvents,
  ]);
  assertNoHarnessEventOverrides(participantRules, reservedEvents);
  assertParticipantBoundary(participantRules, {
    proofEvent: body.proof,
    sealedFields: env.examiner.sealedFields,
    sealedActions: [...env.examiner.sealedActions, ...grading.sealedActions],
  });
  assertParticipantReducersBoundary(participantReducers, {
    sealedFields: env.examiner.sealedFields,
    reservedStateKeys: Object.keys(body.initial),
  });
  let { specs } = env;
  if (config.mode !== "native") {
    specs = specs.map((entry) => withRefusalMonitor(entry, refused));
  }
  const fencedRules = fenceParticipantStepRules(participantRules, {
    mode: config.mode,
    refusedPort: refused,
  });
  return program({
    name,
    clusters: [env.cluster],
    specs,
    initial: { ...config.initial, ...body.initial },
    reducers: mergeLessonReducers(body.reducers, participantReducers),
    rules: [...body.baseRules, ...fencedRules],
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
  const { cleanup, duties, resetAction } = resolveWorldLessonActions(env.world);
  const grading = resolveLessonGrading(env.examiner, config.grading);
  const body = buildLessonBody(config, resetAction, {
    ...(cleanup !== undefined && { cleanup }),
    grading,
  });
  const activeRoutes = activeRoutesFor(body.effects, env.routes);
  const contract = spec({
    scope: name,
    limit: body.limit,
    proof: body.proof,
    effects: body.effects,
    ...(mode !== "native" && { emits: { [refused]: {} } }),
  });
  const source = lessonSource(name, config, { body, grading });
  const isWorldOnly = isWorldOnlyEffects(env.world.id, env.world.endpoint.actions, {
    effects: body.effects,
    ...(config.participantRules !== undefined && { participantRules: config.participantRules }),
  });
  const objective: CheckObjective = {
    action: body.action,
    timeoutMs: trialPlan.timeoutMs,
    ...(isWorldOnly && { endpoint: env.world.endpoint }),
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
