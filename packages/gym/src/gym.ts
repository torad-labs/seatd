import { compose, fragment } from "@seatd/workflow/fragments";
import {
  type CheckObjective,
  type CleanupIntent,
  type Contract,
  type Controller,
  on,
  program,
  reduce,
  type Shape,
  type Source,
  spec,
} from "@seatd/workflow/program";
import {
  capture as createCapture,
  labels as createLabels,
  prepare as createPrepare,
  trials as createTrials,
  view as createView,
} from "./dialect.ts";
import { exercise as createExercise } from "./exercise.ts";
import type {
  BatchManifest,
  CaptureClass,
  CaptureSpec,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExercisePlan,
  LabelRule,
  LessonConfig,
  LessonPlan,
  PrepareConfig,
  PreparePlan,
  Project,
  Receipt,
  Recipe,
  Slot,
  TransferExerciseConfig,
  TrialsConfig,
  TrialsPlan,
  ViewSpec,
  WrapExerciseConfig,
} from "./gym.types.ts";
import { lesson as createLesson, wrapExercise as createWrappedExercise } from "./lesson.ts";
import { environment as createEnvironment, isPositive, isPresent, slotsFor } from "./roles.ts";

const MAX_REQUESTS = 64;
const closedShape: Shape = { evidence: "string", observationVersion: "string", end: "string" };
const observationShape: Shape = { epoch: "string", observationVersion: "string" };

function wrap(instance: string, source: Source): Source {
  return compose(instance, [fragment(instance, source)]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function start(action: string, cleanup?: CleanupIntent): Controller {
  return on({ id: "begin", when: "program.started" }, ({ request }) => {
    if (cleanup !== undefined) {
      return request(action, { subject: "subject" }, { onExit: [cleanup] });
    }
    return request(action, { subject: "subject" });
  });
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
  return on({ id: `act.${when}`, when }, ({ request }) =>
    request(action, { subject: "subject", epoch: "epoch", observationVersion: "observationVersion" }),
  );
}

function interactive(recipe: Recipe): Project {
  const patch = { observationVersion: "observationVersion" };
  const source = program({
    name: recipe.name,
    initial: { subject: "", epoch: "", observationVersion: "" },
    reducers: [
      remember,
      reduce({ id: "baseline", when: "ready" }, { epoch: "epoch", ...patch }),
      reduce({ id: "update", when: "advanced" }, patch),
    ],
    rules: [reset(), step("ready"), step("advanced"), finish, failed("unclean"), failed("interrupted")],
  });
  const contract = spec({
    scope: recipe.name,
    limit: recipe.maxSteps + 1,
    proof: "closed",
    effects: {
      reset: { input: { subject: "string" }, outcomes: { ready: observationShape, unclean: {} } },
      step: {
        input: { subject: "string", ...observationShape },
        outcomes: { advanced: { observationVersion: "string" }, closed: closedShape, interrupted: {} },
      },
    },
  });
  return project(recipe, source, { action: "reset", contract });
}

function episode(mode: "native" | "interactive", recipe: Recipe): Project {
  if (mode === "native") {
    return native(recipe);
  }
  return interactive(recipe);
}

function member(batch: BatchManifest, candidate: Slot): boolean {
  return batch.slots.some(({ id, subject }) => id === candidate.id && subject === candidate.subject);
}

/** Validate an independently supplied result; neither a successful stop nor a missing grade is a score. */
function validReceipt(slot: Slot, row: unknown): row is Receipt {
  if (!isRecord(row)) {
    return false;
  }
  return (
    row.id === slot.id &&
    row.subject === slot.subject &&
    isPresent(row.evidence) &&
    isPresent(row.observationVersion) &&
    (row.end === "terminated" || row.end === "truncated") &&
    row.cleaned === true &&
    Number.isFinite(row.reward)
  );
}

/** Strict view in manifest order. Reject duplicate, missing or foreign physical attempts. */
function results(batch: BatchManifest, receipts: readonly Receipt[]): Receipt[] {
  const byId = new Map(receipts.map((row) => [row.id, row]));
  if (byId.size !== receipts.length || receipts.length !== batch.slots.length) {
    throw new Error("Expected one receipt per trial");
  }
  return batch.slots.map((slot) => {
    const row = byId.get(slot.id);
    if (!validReceipt(slot, row)) {
      throw new Error(`Invalid receipt for trial: ${slot.id}`);
    }
    return row;
  });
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

function labels(rules: readonly LabelRule[]): readonly LabelRule[] {
  return createLabels(rules);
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

function exercise(name: string, config: TransferExerciseConfig): ExercisePlan {
  return createExercise(name, config);
}

function wrapExercise(
  name: string,
  config: WrapExerciseConfig,
): { readonly source: Source; readonly objective: CheckObjective } {
  return createWrappedExercise(name, config);
}

export type {
  BatchManifest,
  BuilderRole,
  CaptureClass,
  CaptureSpec,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExaminerRole,
  ExercisePlan,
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
  TransferExerciseConfig,
  Trial,
  TrialsConfig,
  TrialsPlan,
  ViewSpec,
  WorldRole,
  WrapExerciseConfig,
} from "./gym.types.ts";
export {
  capture,
  environment,
  episode,
  exercise,
  interactive,
  labels,
  lesson,
  member,
  native,
  prepare,
  reduceTrials,
  reset,
  results,
  step,
  trials,
  validReceipt,
  view,
  wrap,
  wrapExercise,
};
