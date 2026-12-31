import {
  type CleanupIntent,
  type Controller,
  type Effect,
  type Fields,
  programAction,
  type Reducer,
  reduce,
  type Shape,
} from "@seatd/program/program";
import type { LessonConfig } from "./gym.types.ts";
import {
  defaultReadsForShape,
  type ResolvedLessonGrading,
  resolveLessonGrading,
} from "./lesson-grading.policy.ts";
import { hasOtherCapWithAction } from "./lesson-schema.policy.ts";
import {
  buildAutoPatchForShape,
  collectMappedDefaults,
  collectShapeDefaults,
} from "./lesson-state.policy.ts";

const closedShape: Shape = { evidence: "string", observationVersion: "string", end: "string" };
const observationShape: Shape = { epoch: "string", observationVersion: "string" };

function startWithCleanup(
  action: string,
  cleanup?: CleanupIntent,
  options?: { readonly inputShape?: Shape; readonly cap?: string },
): Controller {
  const inputShape = options?.inputShape ?? { subject: "string" };
  const begin = programAction(action, inputShape).from(defaultReadsForShape(inputShape));
  return {
    id: "begin",
    when: "program.started",
    intent: {
      ...begin,
      ...(options?.cap !== undefined && { cap: options.cap }),
      ...(cleanup !== undefined && { onExit: [cleanup] }),
    },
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
  readonly isFenced: boolean;
  readonly readyOutcome: string;
  readonly advancedOutcome: string;
  readonly closedOutcome: string;
  readonly hasActionCollision: boolean;
  readonly initial: Fields;
  readonly autoInitial: Fields;
  readonly reducers: readonly Reducer[];
  readonly autoReducers: readonly Reducer[];
  readonly baseRules: readonly Controller[];
  readonly autoParticipantRules: readonly Controller[];
  readonly failureEvents: readonly string[];
  readonly emits: Readonly<Record<string, Shape>>;
  readonly effects: Record<string, Effect>;
  readonly grading: ResolvedLessonGrading;
}

function buildNativeCloseRule(
  closeOutcome: string,
  hasGrading: boolean,
  options: { readonly grading: ResolvedLessonGrading },
): Controller {
  if (!hasGrading && closeOutcome === "closed") {
    return finish;
  }
  const { closeExit } = options.grading;
  const isReq = closeExit.kind === "request";
  return {
    id: "complete",
    when: closeOutcome,
    ...(isReq && { reads: Object.values(closeExit.reads), requests: [closeExit.action] }),
    intent: closeExit,
  };
}

function resolveNativeEpisodeShapes(
  config: LessonConfig,
  episodeBare: string,
): {
  readonly episodeOp: NonNullable<LessonConfig["environment"]["world"]["operations"]>[string] | undefined;
  readonly closeOutcome: string;
  readonly failOutcomes: readonly string[];
  readonly entryInput: Shape;
  readonly closeShape: Shape;
  readonly outcomes: Record<string, Shape>;
} {
  const { environment: env, schema } = config;
  const episodeOp = env.world.operations?.[episodeBare];
  const opOutcomes = Object.keys(episodeOp?.outcomes ?? {});
  let closeOutcome = "closed";
  if (episodeOp !== undefined && !Object.hasOwn(episodeOp.outcomes, "closed")) {
    closeOutcome = episodeOp.success ?? opOutcomes[0] ?? "closed";
  }
  let failOutcomes: readonly string[] = ["interrupted"];
  if (episodeOp !== undefined) {
    failOutcomes = opOutcomes.filter((key) => key !== closeOutcome);
  }
  let entryInput: Shape = { subject: "string", ...schema?.input };
  let closeShape: Shape = { ...closedShape, ...schema?.closed };
  if (episodeOp !== undefined) {
    entryInput = { ...episodeOp.input, ...schema?.input };
    closeShape = { ...(episodeOp.outcomes[closeOutcome] ?? {}), ...schema?.closed };
  }
  const outcomes: Record<string, Shape> = {
    [closeOutcome]: closeShape,
    ...Object.fromEntries(failOutcomes.map((key) => [key, episodeOp?.outcomes[key] ?? {}])),
  };
  return { episodeOp, closeOutcome, failOutcomes, entryInput, closeShape, outcomes };
}

function buildNativeAutoState(
  shapes: ReturnType<typeof resolveNativeEpisodeShapes>,
  grading: ResolvedLessonGrading,
  sealedFieldList: readonly string[],
): { readonly autoInitial: Fields; readonly autoReducers: readonly Reducer[] } {
  const sealedFields = new Set(sealedFieldList);
  const entryNeededKeys = new Set(Object.keys(shapes.entryInput));
  const gradingNeededKeys = new Set(Object.values(grading.gradingReads));
  const autoInitial: Record<string, Fields[string]> = {};
  collectShapeDefaults(shapes.entryInput, autoInitial, { sealedFields, neededKeys: entryNeededKeys });
  collectShapeDefaults(shapes.closeShape, autoInitial, { sealedFields, neededKeys: gradingNeededKeys });
  collectMappedDefaults(grading.gradingInputShape, grading.gradingReads, {
    target: autoInitial,
    sealedFields,
  });
  const closeReducer = buildAutoPatchForShape("auto.closed", shapes.closeOutcome, {
    shape: shapes.closeShape,
    sealedFields,
    neededKeys: gradingNeededKeys,
  });
  const autoReducers: Reducer[] = [];
  if (closeReducer !== undefined) {
    autoReducers.push(closeReducer);
  }
  return { autoInitial, autoReducers };
}

function buildNativeLessonBody(
  config: LessonConfig,
  options: { readonly cleanup?: CleanupIntent; readonly hasCleanupCollision: boolean },
): LessonBody {
  const { environment: env } = config;
  const episodeBare = env.world.episodeAction ?? "episode";
  const hasEpisodeCollision = hasOtherCapWithAction(env.world.id, episodeBare, { allCaps: env.caps });
  let episodeAction = episodeBare;
  if (hasEpisodeCollision) {
    episodeAction = `${env.world.id}.${episodeBare}`;
  }
  const shapes = resolveNativeEpisodeShapes(config, episodeBare);
  const grading = resolveLessonGrading(env.examiner, config.grading, {
    defaultProof: shapes.closeOutcome,
  });
  const { autoInitial, autoReducers } = buildNativeAutoState(shapes, grading, env.examiner.sealedFields);
  return {
    action: episodeAction,
    proof: grading.proof,
    limit: 1 + grading.extraBudget,
    isFenced: false,
    readyOutcome: "ready",
    advancedOutcome: "advanced",
    closedOutcome: shapes.closeOutcome,
    hasActionCollision: hasEpisodeCollision || options.hasCleanupCollision,
    initial: { subject: "" },
    autoInitial,
    reducers: [remember],
    autoReducers,
    baseRules: [
      startWithCleanup(episodeAction, options.cleanup, {
        inputShape: shapes.entryInput,
        ...(hasEpisodeCollision && { cap: env.world.id }),
      }),
      buildNativeCloseRule(shapes.closeOutcome, grading.extraBudget > 0, { grading }),
      ...grading.extraRules,
      ...shapes.failOutcomes.map(failOn),
    ],
    autoParticipantRules: [],
    failureEvents: [...shapes.failOutcomes, ...grading.failureEvents],
    emits: {},
    effects: {
      [episodeAction]: {
        cap: env.world.id,
        input: shapes.entryInput,
        outcomes: shapes.outcomes,
        ...(shapes.episodeOp?.retry !== undefined && { retry: shapes.episodeOp.retry }),
      },
      ...grading.extraEffects,
    },
    grading,
  };
}

export type { LessonBody };
export {
  buildNativeLessonBody,
  closedShape,
  failOn,
  finish,
  observationShape,
  refused,
  remember,
  startWithCleanup,
};
