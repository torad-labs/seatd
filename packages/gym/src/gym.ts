/**
 * Layer-2 evaluation and environment authoring (`@seatd/gym`).
 *
 * Wraps unchanged `@seatd/program` fragments into isolated exercises (`exercise`),
 * multi-turn interactive rollouts (`episode`), and seeded multi-repeat manifests (`trials`),
 * compiling down to standard `ProgramPlan` data with sealed examiner grading.
 */
import { compose, fragment } from "@seatd/program/fragments";
import {
  type CleanupIntent,
  type Contract,
  type Controller,
  MAX_REQUESTS,
  on,
  program,
  programAction,
  reduce,
  type Shape,
  type Source,
  spec,
} from "@seatd/program/program";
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
import type {
  BatchManifest,
  CaptureClass,
  CaptureSpec,
  EnvironmentConfig,
  EnvironmentDescriptor,
  LabelRule,
  LessonConfig,
  LessonPlan,
  PrepareConfig,
  PreparePlan,
  Project,
  Receipt,
  Recipe,
  Slot,
  TrialsConfig,
  TrialsPlan,
  ViewSpec,
} from "./gym.types.ts";
import { lesson as createLesson, interactiveBody, refused, startWithCleanup as start } from "./lesson.ts";
import {
  trainingReview as createTrainingReview,
  lessonAttachment as makeLessonAttachment,
  REVIEW_AUDIT_INPUT_SHAPE as reviewAuditInputShape,
  REVIEW_COMPLETED_SHAPE as reviewCompletedShape,
  REVIEW_SETTLED_SHAPE as reviewSettledShape,
  REVIEW_SKIPPED_SHAPE as reviewSkippedShape,
} from "./review.ts";
import { environment as createEnvironment, isPositive, slotsFor } from "./roles.ts";
import { trialCounts as countTrials } from "./trial-counts.ts";
import {
  type Attempt,
  type AttemptReceipt,
  validReceipt as isReceipt,
  results as orderedResults,
  settleTrials as settle,
  type TrialOutcome,
} from "./trial-results.ts";

const trialCounts: typeof countTrials = countTrials;
const trainingReview: typeof createTrainingReview = createTrainingReview;
const lessonAttachment: typeof makeLessonAttachment = makeLessonAttachment;
const REVIEW_AUDIT_INPUT_SHAPE: typeof reviewAuditInputShape = reviewAuditInputShape;
const REVIEW_COMPLETED_SHAPE: typeof reviewCompletedShape = reviewCompletedShape;
const REVIEW_SETTLED_SHAPE: typeof reviewSettledShape = reviewSettledShape;
const REVIEW_SKIPPED_SHAPE: typeof reviewSkippedShape = reviewSkippedShape;
const closedShape: Shape = { evidence: "string", observationVersion: "string", end: "string" };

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

function failed(when: string): Controller {
  return on({ id: `fail.${when}`, when }, ({ stop }) => stop("failure"));
}

const remember = reduce({ id: "pin", when: "program.started" }, { subject: "subject" });
const finish = on({ id: "complete", when: "closed" }, ({ stop }) => stop("success"));

/** One request per trial. The native binding enforces the step bound in its pinned subject. */
function native(recipe: Recipe): Project {
  const source = program({
    name: recipe.name,
    initial: { subject: "" },
    reducers: [remember],
    rules: [start("episode"), finish, failed("interrupted")],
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

function reset(action = "reset", cleanup?: CleanupIntent): Controller {
  return start(action, cleanup);
}

/** Both fresh and subsequent observations pin the exact epoch and revision consumed by the step. */
function step(when: "ready" | "advanced", action = "step"): Controller {
  const turn = programAction(action, { subject: "string", epoch: "string", observationVersion: "string" });
  return {
    id: `act.${when}`,
    when,
    intent: turn.from({ subject: "subject", epoch: "epoch", observationVersion: "observationVersion" }),
  };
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

function member(batch: BatchManifest, candidate: Slot): boolean {
  return batch.slots.some(({ id, subject }) => id === candidate.id && subject === candidate.subject);
}

/** Reduce trial receipts strictly in manifest order, rejecting duplicates or invalid receipts. */
function reduceTrials(plan: { readonly batch: BatchManifest }, receipts: readonly Receipt[]): Receipt[] {
  return results(plan.batch, receipts);
}

function environment(name: string, config: EnvironmentConfig): EnvironmentDescriptor {
  return createEnvironment(name, config);
}

function prepare(name: string, config: PrepareConfig): PreparePlan {
  return createPrepare(name, config);
}

function trials(name: string, config: TrialsConfig): TrialsPlan {
  return createTrials(name, config);
}

function labels(rules: readonly LabelRule[]): readonly LabelRule[];
function labels(suite: GradingSuite): GradingSuite;
function labels(input: GradingSuite | readonly LabelRule[]): GradingSuite | readonly LabelRule[] {
  if ("examiner" in input) {
    return input;
  }
  return createLabels(input);
}

function capture(classes: readonly CaptureClass[], options?: { readonly retention?: number }): CaptureSpec {
  return createCapture(classes, options);
}

function view(
  name: string,
  config: {
    readonly purpose: ViewSpec["purpose"];
    readonly subscriber: string;
    readonly fields: readonly string[];
    readonly rules: readonly LabelRule[];
    readonly capture: CaptureSpec;
    readonly isRequired?: true;
  },
): ViewSpec {
  return createView(name, config);
}

function lesson(name: string, config: LessonConfig): LessonPlan {
  return createLesson(name, config);
}

const exercise: typeof createExercise = createExercise;
const episode: typeof createEpisode = createEpisode;

function results(batch: BatchManifest, receipts: readonly Receipt[]): Receipt[] {
  return orderedResults(batch, receipts);
}

function validReceipt(slot: Slot, row: unknown): row is Receipt {
  return isReceipt(slot, row);
}

function settleTrials(
  plan: TrialsPlan,
  admitted: readonly Attempt[],
  receipts: readonly AttemptReceipt[],
  stoppedAfter?: number,
): TrialOutcome {
  return settle(plan, admitted, receipts, stoppedAfter);
}

export type { EpisodeConfig } from "./episode.ts";
export type { ExerciseConfig } from "./exercise.ts";
export type { GradingSuite } from "./grading.ts";
export type {
  BatchManifest,
  BuilderRole,
  CaptureClass,
  CaptureSpec,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExaminerRole,
  LabelDecision,
  LabelMapping,
  LabelRule,
  LessonConfig,
  LessonPlan,
  ParticipantRole,
  PrepareConfig,
  PreparePlan,
  Project,
  Receipt,
  Recipe,
  ServiceRole,
  Slot,
  Trial,
  TrialsConfig,
  TrialsPlan,
  ViewSpec,
  WorldRole,
} from "./gym.types.ts";
export type {
  RentalHostCheckOptions,
  RentalHostVerdict,
  ReviewAuditInput,
  ReviewFinding,
  ReviewFindingValidation,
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
  member,
  native,
  prepare,
  REVIEW_AUDIT_INPUT_SHAPE,
  REVIEW_COMPLETED_SHAPE,
  REVIEW_SETTLED_SHAPE,
  REVIEW_SKIPPED_SHAPE,
  reduceTrials,
  reset,
  results,
  settleTrials,
  step,
  trainingReview,
  trialCounts,
  trials,
  validReceipt,
  view,
  wrap,
};
