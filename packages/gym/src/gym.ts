/**
 * Layer-2 evaluation and environment authoring (`@seatd/gym`).
 *
 * Wraps unchanged `@seatd/program` fragments into isolated exercises (`exercise`),
 * multi-turn interactive rollouts (`episode`), and seeded multi-repeat manifests (`trials`),
 * compiling down to standard `ProgramPlan` data with sealed examiner grading.
 */
import { compose, fragment } from "@seatd/program/fragments";
import { type Contract, MAX_REQUESTS, program, type Source, spec } from "@seatd/program/program";
import {
  capture as createCapture,
  labels as createLabels,
  prepare as createPrepare,
  trials as createTrials,
  view as createView,
} from "./dialect.ts";
import { episode as createEpisode } from "./episode.ts";
import { exercise as createExercise } from "./exercise.ts";
import type { GradingSuite } from "./grading.ts";
import type { BatchManifest, LabelRule, Project, Receipt, Recipe } from "./gym.types.ts";
import { lesson as createLesson } from "./lesson.ts";
import { interactiveBody } from "./lesson-body.policy.ts";
import { closedShape, failOn, finish, refused, remember, startWithCleanup } from "./lesson-native.policy.ts";
import { organism as createOrganism } from "./organism.ts";
import {
  setDefaultReviewRunnerCmd as configureReviewRunnerCmd,
  trainingReview as createTrainingReview,
} from "./review.ts";
import {
  lessonAttachment as makeLessonAttachment,
  REVIEW_AUDIT_INPUT_SHAPE as reviewAuditInputShape,
  REVIEW_COMPLETED_SHAPE as reviewCompletedShape,
  REVIEW_SETTLED_SHAPE as reviewSettledShape,
  REVIEW_SKIPPED_SHAPE as reviewSkippedShape,
} from "./review-shapes.policy.ts";
import { environment as createEnvironment, isPositive, slotsFor } from "./roles.ts";
import { trialCounts as countTrials } from "./trial-counts.ts";
import { results as orderedResults, settleTrials as settle } from "./trial-results.ts";

const trialCounts: typeof countTrials = countTrials;
const setDefaultReviewRunnerCmd: typeof configureReviewRunnerCmd = configureReviewRunnerCmd;
const trainingReview: typeof createTrainingReview = createTrainingReview;
const lessonAttachment: typeof makeLessonAttachment = makeLessonAttachment;
const REVIEW_AUDIT_INPUT_SHAPE: typeof reviewAuditInputShape = reviewAuditInputShape;
const REVIEW_COMPLETED_SHAPE: typeof reviewCompletedShape = reviewCompletedShape;
const REVIEW_SETTLED_SHAPE: typeof reviewSettledShape = reviewSettledShape;
const REVIEW_SKIPPED_SHAPE: typeof reviewSkippedShape = reviewSkippedShape;
const environment: typeof createEnvironment = createEnvironment;
const prepare: typeof createPrepare = createPrepare;
const trials: typeof createTrials = createTrials;
const capture: typeof createCapture = createCapture;
const view: typeof createView = createView;
const lesson: typeof createLesson = createLesson;
const organism: typeof createOrganism = createOrganism;
const exercise: typeof createExercise = createExercise;
const episode: typeof createEpisode = createEpisode;
const settleTrials: typeof settle = settle;

function wrap(instance: string, source: Source): Source {
  return compose(instance, [fragment(instance, source)], { terminals: [instance] });
}

function project(recipe: Recipe, source: Source, request: { action: string; contract: Contract }): Project {
  const { action, contract } = request;
  const { capacity, maxSteps, timeoutMs, endpoint } = recipe;
  const bounds = [capacity, maxSteps, timeoutMs, recipe.trials.length];
  if (!bounds.every(isPositive) || contract.limit > MAX_REQUESTS) {
    throw new Error("Expected nonempty trials and bounded capacity, duration and steps");
  }
  const slots = slotsFor(recipe.name, recipe.trials, maxSteps);
  const maxActions = slots.length * contract.limit;
  return {
    source,
    objective: { action, timeoutMs, endpoint, contract },
    batch: { version: 1, capacity, slots, maxActions },
  };
}

/** One request per trial. The native binding enforces the step bound in its pinned subject. */
function native(recipe: Recipe): Project {
  const source = program({
    name: recipe.name,
    initial: { subject: "" },
    reducers: [remember],
    rules: [startWithCleanup("episode"), finish, failOn("interrupted")],
  });
  const contract = spec({
    scope: recipe.name,
    limit: 1,
    proof: "closed",
    effects: {
      episode: { input: { subject: "string" }, outcomes: { closed: closedShape, interrupted: {} } },
    },
  });
  return project(recipe, source, { action: "episode", contract });
}

function interactive(recipe: Recipe): Project {
  const body = interactiveBody(recipe.maxSteps, "reset");
  const source = program({
    name: recipe.name,
    initial: body.initial,
    reducers: body.reducers,
    rules: body.baseRules,
  });
  const contract = spec({
    scope: recipe.name,
    limit: body.limit,
    proof: "closed",
    emits: { [refused]: {} },
    effects: body.effects,
  });
  return project(recipe, source, { action: body.action, contract });
}

/** Reduce trial receipts strictly in manifest order, rejecting duplicates or invalid receipts. */
function reduceTrials(plan: { readonly batch: BatchManifest }, receipts: readonly Receipt[]): Receipt[] {
  return orderedResults(plan.batch, receipts);
}

function labels(rules: readonly LabelRule[]): readonly LabelRule[];
function labels(suite: GradingSuite): GradingSuite;
function labels(input: GradingSuite | readonly LabelRule[]): GradingSuite | readonly LabelRule[] {
  if ("examiner" in input) {
    return input;
  }
  return createLabels(input);
}

export type { EpisodeConfig } from "./episode.ts";
export type { ExerciseConfig } from "./exercise.ts";
export type { GradingSuite } from "./grading.ts";
export type {
  BatchManifest,
  BuilderBindingRole,
  BuilderRole,
  BuilderRoleInput,
  CaptureClass,
  CaptureSpec,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExaminerBindingRole,
  ExaminerRole,
  ExaminerRoleInput,
  LabelDecision,
  LabelMapping,
  LabelRule,
  LessonConfig,
  LessonGradingConfig,
  LessonPlan,
  LessonSchemaConfig,
  ParticipantBindingRole,
  ParticipantMoveMap,
  ParticipantMoves,
  ParticipantRole,
  ParticipantRoleInput,
  PrepareConfig,
  PreparePlan,
  Project,
  Receipt,
  Recipe,
  ServiceBindingRole,
  ServiceRole,
  ServiceRoleInput,
  Slot,
  Trial,
  TrialsConfig,
  TrialsPlan,
  ViewSpec,
  WorldBindingRole,
  WorldRole,
  WorldRoleInput,
} from "./gym.types.ts";
export type {
  OrganismArchitectSpec,
  OrganismBudgetConfig,
  OrganismChildEnvelope,
  OrganismConfig,
  OrganismExaminerSpec,
  OrganismGateSpec,
  OrganismPlan,
  OrganismReviewSpec,
} from "./organism.types.ts";
export type {
  RentalHostCheckOptions,
  RentalHostVerdict,
  ReviewAuditInput,
  ReviewFinding,
  ReviewFindingValidation,
  ReviewPathInput,
  ReviewPathListInput,
  ReviewPromptOptions,
  TrainingReviewConfig,
  TrainingReviewOutcomes,
  TrainingReviewRules,
  TrainingReviewRulesOptions,
  TrainingReviewUnit,
  ValidateReviewFindingOptions,
} from "./review.types.ts";
export type { TrialCounts } from "./trial-counts.ts";
export type { Attempt, AttemptReceipt, TrialOutcome } from "./trial-results.ts";
export {
  capture,
  environment,
  episode,
  exercise,
  interactive,
  labels,
  lesson,
  lessonAttachment,
  native,
  organism,
  prepare,
  REVIEW_AUDIT_INPUT_SHAPE,
  REVIEW_COMPLETED_SHAPE,
  REVIEW_SETTLED_SHAPE,
  REVIEW_SKIPPED_SHAPE,
  reduceTrials,
  setDefaultReviewRunnerCmd,
  settleTrials,
  trainingReview,
  trialCounts,
  trials,
  view,
  wrap,
};
