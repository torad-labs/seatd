import {
  type CleanupIntent,
  type Controller,
  type Effect,
  type Fields,
  MAX_REQUESTS,
  type Reducer,
  type Shape,
} from "@seatd/program/program";
import type { LessonConfig, LessonSchemaConfig } from "./gym.types.ts";
import {
  emptyLessonGrading,
  type ResolvedLessonGrading,
  resolveLessonGrading,
} from "./lesson-grading.policy.ts";
import { buildObservationReducers } from "./lesson-monitors.policy.ts";
import { resolvePolicyExtraStepInput } from "./lesson-moves.policy.ts";
import {
  buildNativeLessonBody,
  closedShape,
  failOn,
  type LessonBody,
  observationShape,
  refused,
  remember,
  startWithCleanup,
} from "./lesson-native.policy.ts";
import { resolveAutoParticipantWiring } from "./lesson-participant.policy.ts";
import {
  buildInteractiveStepRules,
  hasOtherCapWithAction,
  type resolveWorldLessonActions,
} from "./lesson-schema.policy.ts";
import { type ResolvedInteractiveShapes, resolveInteractiveShapes } from "./lesson-shapes.policy.ts";

interface InteractiveBodyOptions {
  readonly cap?: string;
  readonly hasResetCollision?: boolean;
  readonly hasStepCollision?: boolean;
  readonly cleanup?: CleanupIntent;
  readonly stepAction?: string;
  readonly schema?: LessonSchemaConfig;
  readonly grading?: ResolvedLessonGrading;
  readonly participantEvents?: ReadonlySet<string>;
  readonly precomputedShapes?: ResolvedInteractiveShapes;
  readonly stepReadsOverride?: Readonly<Record<string, string>>;
  readonly extraLimit?: number;
  readonly extraEffects?: Readonly<Record<string, Effect>>;
  readonly extraEmits?: Readonly<Record<string, Shape>>;
  readonly autoParticipantRules?: readonly Controller[];
  readonly autoReducers?: readonly Reducer[];
  readonly autoInitial?: Fields;
  readonly extraFailureEvents?: readonly string[];
}

function buildInteractiveStateAndReducers(shapes: ResolvedInteractiveShapes): {
  readonly initial: Fields;
  readonly reducers: readonly Reducer[];
  readonly fenceFailureRules: readonly Controller[];
} {
  if (!shapes.isFenced) {
    return { initial: { subject: "" }, reducers: [remember], fenceFailureRules: [] };
  }
  return {
    initial: {
      subject: "",
      epoch: "",
      observationVersion: "",
      validObservation: false,
      versions: [],
      pages: [],
    },
    reducers: [
      remember,
      ...buildObservationReducers({
        readyOutcome: shapes.readyOutcome,
        advancedOutcome: shapes.advancedOutcome,
        closedOutcome: shapes.closedOutcome,
      }),
    ],
    fenceFailureRules: [failOn(refused)],
  };
}

function optionalCollisionCap(
  cap: string | undefined,
  hasCollision: boolean | undefined,
): string | undefined {
  if (hasCollision === true) {
    return cap;
  }
  return undefined;
}

function buildInteractiveEffects(
  resetAction: string,
  stepAction: string,
  options: {
    readonly cap: string | undefined;
    readonly shapes: ResolvedInteractiveShapes;
    readonly extraEffects: Readonly<Record<string, Effect>> | undefined;
    readonly gradingEffects: Readonly<Record<string, Effect>>;
  },
): Record<string, Effect> {
  const { cap, shapes } = options;
  return {
    [resetAction]: {
      ...(cap !== undefined && { cap }),
      input: shapes.entryInput,
      outcomes: shapes.resetOutcomes,
    },
    [stepAction]: {
      ...(cap !== undefined && { cap }),
      input: shapes.stepInput,
      outcomes: shapes.stepOutcomes,
    },
    ...options.extraEffects,
    ...options.gradingEffects,
  };
}

function resolveBodyShapes(options: InteractiveBodyOptions | undefined): ResolvedInteractiveShapes {
  if (options?.precomputedShapes !== undefined) {
    return options.precomputedShapes;
  }
  return resolveInteractiveShapes(closedShape, observationShape, {
    ...(options?.schema !== undefined && { schema: options.schema }),
  });
}

function computeInteractiveLimit(maxSteps: number, extraBudget: number): number {
  const baseLimit = maxSteps + 1;
  if (baseLimit <= MAX_REQUESTS) {
    return Math.min(MAX_REQUESTS, baseLimit + extraBudget);
  }
  return baseLimit;
}

function interactiveBody(
  maxSteps: number,
  resetAction: string,
  options?: InteractiveBodyOptions,
): LessonBody {
  const cap = options?.cap;
  const stepAction = options?.stepAction ?? "step";
  const shapes = resolveBodyShapes(options);
  const grading = options?.grading ?? emptyLessonGrading(shapes.closedOutcome);
  const stepCap = optionalCollisionCap(cap, options?.hasStepCollision);
  const resetCap = optionalCollisionCap(cap, options?.hasResetCollision);
  const stepRules = buildInteractiveStepRules(options?.participantEvents ?? new Set(), {
    readyOutcome: shapes.readyOutcome,
    advancedOutcome: shapes.advancedOutcome,
    closedOutcome: shapes.closedOutcome,
    stepAction,
    ...(stepCap !== undefined && { stepCap }),
    stepReads: options?.stepReadsOverride ?? shapes.stepReads,
    closeExit: grading.closeExit,
    isFenced: shapes.isFenced,
    refusedPort: refused,
  });
  const worldFailEvents = [...new Set([...shapes.resetFailOutcomes, ...shapes.stepFailOutcomes])];
  const { initial, reducers, fenceFailureRules } = buildInteractiveStateAndReducers(shapes);
  const limit = computeInteractiveLimit(maxSteps, (options?.extraLimit ?? 0) + grading.extraBudget);
  return {
    action: resetAction,
    proof: grading.proof,
    limit,
    isFenced: shapes.isFenced,
    readyOutcome: shapes.readyOutcome,
    advancedOutcome: shapes.advancedOutcome,
    closedOutcome: shapes.closedOutcome,
    hasActionCollision: options?.hasResetCollision === true || options?.hasStepCollision === true,
    initial,
    autoInitial: options?.autoInitial ?? {},
    reducers,
    autoReducers: options?.autoReducers ?? [],
    baseRules: [
      startWithCleanup(resetAction, options?.cleanup, {
        inputShape: shapes.entryInput,
        ...(resetCap !== undefined && { cap: resetCap }),
      }),
      ...stepRules,
      ...grading.extraRules,
      ...fenceFailureRules,
      ...worldFailEvents.map(failOn),
    ],
    autoParticipantRules: options?.autoParticipantRules ?? [],
    failureEvents: [...worldFailEvents, ...grading.failureEvents, ...(options?.extraFailureEvents ?? [])],
    emits: { ...(shapes.isFenced && { [refused]: {} }), ...options?.extraEmits },
    effects: buildInteractiveEffects(resetAction, stepAction, {
      cap,
      shapes,
      extraEffects: options?.extraEffects,
      gradingEffects: grading.extraEffects,
    }),
    grading,
  };
}

function computeLessonInteractiveShapes(
  config: LessonConfig,
  resetBareAction: string,
  stepBare: string,
): ResolvedInteractiveShapes {
  const { environment: env, schema } = config;
  const resetOp = env.world.operations?.[resetBareAction];
  const stepOp = env.world.operations?.[stepBare];
  const extraStepInput = resolvePolicyExtraStepInput(config);
  return resolveInteractiveShapes(closedShape, observationShape, {
    ...(schema !== undefined && { schema }),
    ...(resetOp !== undefined && { resetOp }),
    ...(stepOp !== undefined && { stepOp }),
    ...(Object.keys(extraStepInput).length > 0 && { extraStepInput }),
  });
}

function buildLessonBody(
  config: LessonConfig,
  resetSpec: ReturnType<typeof resolveWorldLessonActions>,
): LessonBody {
  const { environment: env, trials: trialPlan, mode, schema } = config;
  if (mode === "native") {
    return buildNativeLessonBody(config, {
      ...(resetSpec.cleanup !== undefined && { cleanup: resetSpec.cleanup }),
      hasCleanupCollision: resetSpec.hasCleanupCollision,
    });
  }
  const stepBare = env.world.stepAction ?? "step";
  const hasStepCollision = hasOtherCapWithAction(env.world.id, stepBare, { allCaps: env.caps });
  let stepAction = stepBare;
  if (hasStepCollision) {
    stepAction = `${env.world.id}.${stepBare}`;
  }
  const shapes = computeLessonInteractiveShapes(config, resetSpec.resetBareAction, stepBare);
  const grading = resolveLessonGrading(env.examiner, config.grading, {
    defaultProof: shapes.closedOutcome,
  });
  const autoWiring = resolveAutoParticipantWiring(config, {
    maxSteps: trialPlan.maxSteps,
    worldId: env.world.id,
    stepAction,
    ...(hasStepCollision && { stepCap: env.world.id }),
    readyOutcome: shapes.readyOutcome,
    advancedOutcome: shapes.advancedOutcome,
    closedOutcome: shapes.closedOutcome,
    entryInput: shapes.entryInput,
    readyShape: shapes.readyShape,
    advancedShape: shapes.advancedShape,
    closedShape: shapes.closedOutcomeShape,
    stepInput: shapes.stepInput,
    baseStepReads: shapes.stepReads,
    gradingInputShape: grading.gradingInputShape,
    gradingReads: grading.gradingReads,
    sealedFields: new Set(env.examiner.sealedFields),
  });
  return interactiveBody(trialPlan.maxSteps, resetSpec.resetAction, {
    cap: env.world.id,
    hasResetCollision: resetSpec.hasResetCollision || resetSpec.hasCleanupCollision,
    hasStepCollision,
    ...(resetSpec.cleanup !== undefined && { cleanup: resetSpec.cleanup }),
    stepAction,
    ...(schema !== undefined && { schema }),
    grading,
    participantEvents: autoWiring.handledTurnEvents,
    precomputedShapes: shapes,
    stepReadsOverride: autoWiring.stepReads,
    extraLimit: autoWiring.extraLimit,
    extraEffects: autoWiring.extraEffects,
    extraEmits: autoWiring.extraEmits,
    autoParticipantRules: autoWiring.participantRules,
    autoReducers: autoWiring.autoReducers,
    autoInitial: autoWiring.autoInitial,
    extraFailureEvents: autoWiring.failureEvents,
  });
}

export type { InteractiveBodyOptions };
export { buildLessonBody, interactiveBody };
