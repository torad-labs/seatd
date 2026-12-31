import type { Operations, Shape } from "@seatd/program/program";
import type { LessonSchemaConfig } from "./gym.types.ts";
import { defaultReadsForShape } from "./lesson-grading.policy.ts";

type RoleOperation = Operations[string];

const TERMINAL_STEP_NAMES: readonly string[] = ["done", "finished", "completed", "terminal", "ended"];
const FAILURE_OUTCOME_PATTERN = /fail|error|interrupt|abort|unclean|reject|timeout/iu;

interface ResolvedInteractiveShapes {
  readonly isFenced: boolean;
  readonly readyOutcome: string;
  readonly advancedOutcome: string;
  readonly closedOutcome: string;
  readonly resetFailOutcomes: readonly string[];
  readonly stepFailOutcomes: readonly string[];
  readonly entryInput: Shape;
  readonly readyShape: Shape;
  readonly stepInput: Shape;
  readonly stepReads: Readonly<Record<string, string>>;
  readonly advancedShape: Shape;
  readonly closedOutcomeShape: Shape;
  readonly resetOutcomes: Readonly<Record<string, Shape>>;
  readonly stepOutcomes: Readonly<Record<string, Shape>>;
}

interface PayloadShapeBundle {
  readonly entryInput: Shape;
  readonly readyShape: Shape;
  readonly stepInput: Shape;
  readonly advancedShape: Shape;
  readonly closedOutcomeShape: Shape;
}

interface ShapeResolutionContext {
  readonly schema: LessonSchemaConfig | undefined;
  readonly resetOp: RoleOperation | undefined;
  readonly stepOp: RoleOperation | undefined;
  readonly extraStep: Shape;
  readonly readyOutcome: string;
  readonly advancedOutcome: string;
  readonly closedOutcome: string;
}

function resolveStepOutcomeNames(
  stepOp: RoleOperation | undefined,
  schema: LessonSchemaConfig | undefined,
): {
  readonly advancedOutcome: string;
  readonly closedOutcome: string;
  readonly stepFailOutcomes: readonly string[];
} {
  if (stepOp === undefined) {
    return {
      advancedOutcome: schema?.advancedOutcome ?? "advanced",
      closedOutcome: schema?.closedOutcome ?? "closed",
      stepFailOutcomes: ["interrupted"],
    };
  }
  const outcomeKeys = Object.keys(stepOp.outcomes);
  let defaultAdvanced = stepOp.success ?? outcomeKeys[0] ?? "advanced";
  if (Object.hasOwn(stepOp.outcomes, "advanced")) {
    defaultAdvanced = "advanced";
  }
  const advancedOutcome = schema?.advancedOutcome ?? defaultAdvanced;
  const remaining = outcomeKeys.filter((key) => key !== advancedOutcome);
  let closedOutcome = schema?.closedOutcome;
  if (closedOutcome === undefined) {
    if (remaining.includes("closed")) {
      closedOutcome = "closed";
    } else {
      closedOutcome =
        remaining.find((key) => TERMINAL_STEP_NAMES.includes(key)) ??
        remaining.find((key) => key !== stepOp.failure && !FAILURE_OUTCOME_PATTERN.test(key)) ??
        "closed";
    }
  }
  return {
    advancedOutcome,
    closedOutcome,
    stepFailOutcomes: remaining.filter((key) => key !== closedOutcome),
  };
}

function detectInteractiveFencing(
  schema: LessonSchemaConfig | undefined,
  resetOp: RoleOperation | undefined,
  options: { readonly readyOutcome: string },
): boolean {
  if (schema?.isFenced !== undefined) {
    return schema.isFenced;
  }
  if (resetOp !== undefined) {
    const declaredReady = resetOp.outcomes[options.readyOutcome];
    return (
      declaredReady !== undefined &&
      Object.hasOwn(declaredReady, "epoch") &&
      Object.hasOwn(declaredReady, "observationVersion") &&
      Object.hasOwn(declaredReady, "goalAlreadyMet")
    );
  }
  if (schema?.ready !== undefined) {
    return Object.hasOwn(schema.ready, "epoch") && Object.hasOwn(schema.ready, "observationVersion");
  }
  return true;
}

function buildUnfencedPayloadShapes(entryInput: Shape, ctx: ShapeResolutionContext): PayloadShapeBundle {
  const { schema, resetOp, stepOp, extraStep, readyOutcome, advancedOutcome, closedOutcome } = ctx;
  let stepInput: Shape = { subject: "string", ...extraStep };
  if (stepOp !== undefined) {
    stepInput = extraStep;
  }
  let closedOutcomeShape: Shape = { ...schema?.closed };
  if (stepOp !== undefined && Object.hasOwn(stepOp.outcomes, closedOutcome)) {
    closedOutcomeShape = { ...(stepOp.outcomes[closedOutcome] ?? {}), ...schema?.closed };
  }
  return {
    entryInput,
    readyShape: { ...(resetOp?.outcomes[readyOutcome] ?? {}), ...schema?.observation, ...schema?.ready },
    stepInput,
    advancedShape: {
      ...(stepOp?.outcomes[advancedOutcome] ?? {}),
      ...schema?.observation,
      ...schema?.advanced,
    },
    closedOutcomeShape,
  };
}

function buildFencedPayloadShapes(
  entryInput: Shape,
  baseShapes: { readonly baseClosed: Shape; readonly baseObservation: Shape },
  ctx: ShapeResolutionContext,
): PayloadShapeBundle {
  const { schema, resetOp, stepOp, extraStep, readyOutcome, advancedOutcome, closedOutcome } = ctx;
  const obs: Shape = { ...schema?.observation, ...baseShapes.baseObservation };
  let readyShape: Shape = { ...obs, ...schema?.ready, goalAlreadyMet: "boolean" };
  if (resetOp !== undefined) {
    readyShape = { ...(resetOp.outcomes[readyOutcome] ?? {}), ...schema?.observation, ...schema?.ready };
  }
  let stepInput: Shape = { subject: "string", ...extraStep, ...baseShapes.baseObservation };
  if (stepOp !== undefined) {
    stepInput = extraStep;
  }
  let advancedShape: Shape = { ...obs, ...schema?.advanced };
  if (stepOp !== undefined) {
    advancedShape = {
      ...(stepOp.outcomes[advancedOutcome] ?? {}),
      ...schema?.observation,
      ...schema?.advanced,
    };
  }
  let closedOutcomeShape: Shape = { ...baseShapes.baseClosed, ...schema?.closed, epoch: "string" };
  if (stepOp !== undefined && Object.hasOwn(stepOp.outcomes, closedOutcome)) {
    closedOutcomeShape = { ...(stepOp.outcomes[closedOutcome] ?? {}), ...schema?.closed };
  }
  return { entryInput, readyShape, stepInput, advancedShape, closedOutcomeShape };
}

function buildStepReadsForInteractive(
  stepInput: Shape,
  isFenced: boolean,
  options: { readonly schema: LessonSchemaConfig | undefined },
): Readonly<Record<string, string>> {
  return {
    ...defaultReadsForShape(stepInput),
    ...options.schema?.stepReads,
    ...(isFenced && Object.hasOwn(stepInput, "epoch") && { epoch: "epoch" }),
    ...(isFenced &&
      Object.hasOwn(stepInput, "observationVersion") && {
        observationVersion: "observationVersion",
      }),
  };
}

function resolveReadyAndFailOutcomes(
  resetOp: RoleOperation | undefined,
  schema: LessonSchemaConfig | undefined,
): { readonly readyOutcome: string; readonly resetFailOutcomes: readonly string[] } {
  let defaultReady = resetOp?.success ?? Object.keys(resetOp?.outcomes ?? {})[0] ?? "ready";
  if (resetOp !== undefined && Object.hasOwn(resetOp.outcomes, "ready")) {
    defaultReady = "ready";
  }
  const readyOutcome = schema?.readyOutcome ?? defaultReady;
  if (resetOp === undefined) {
    return { readyOutcome, resetFailOutcomes: ["unclean"] };
  }
  return {
    readyOutcome,
    resetFailOutcomes: Object.keys(resetOp.outcomes).filter((key) => key !== readyOutcome),
  };
}

function resolveInteractiveShapes(
  baseClosedShape: Shape,
  baseObservationShape: Shape,
  options?: {
    readonly schema?: LessonSchemaConfig;
    readonly resetOp?: RoleOperation;
    readonly stepOp?: RoleOperation;
    readonly extraStepInput?: Shape;
  },
): ResolvedInteractiveShapes {
  const schema = options?.schema;
  const resetOp = options?.resetOp;
  const stepOp = options?.stepOp;
  const { readyOutcome, resetFailOutcomes } = resolveReadyAndFailOutcomes(resetOp, schema);
  const { advancedOutcome, closedOutcome, stepFailOutcomes } = resolveStepOutcomeNames(stepOp, schema);
  const isFenced = detectInteractiveFencing(schema, resetOp, { readyOutcome });
  const extraStep: Shape = { ...(stepOp?.input ?? {}), ...options?.extraStepInput, ...schema?.stepInput };
  let entryInput: Shape = { subject: "string", ...schema?.input };
  if (resetOp !== undefined) {
    entryInput = { ...resetOp.input, ...schema?.input };
  }
  const ctx: ShapeResolutionContext = {
    schema,
    resetOp,
    stepOp,
    extraStep,
    readyOutcome,
    advancedOutcome,
    closedOutcome,
  };
  let payloadShapes = buildUnfencedPayloadShapes(entryInput, ctx);
  if (isFenced) {
    payloadShapes = buildFencedPayloadShapes(
      entryInput,
      { baseClosed: baseClosedShape, baseObservation: baseObservationShape },
      ctx,
    );
  }
  return {
    isFenced,
    readyOutcome,
    advancedOutcome,
    closedOutcome,
    resetFailOutcomes,
    stepFailOutcomes,
    ...payloadShapes,
    stepReads: buildStepReadsForInteractive(payloadShapes.stepInput, isFenced, { schema }),
    resetOutcomes: {
      [readyOutcome]: payloadShapes.readyShape,
      ...Object.fromEntries(resetFailOutcomes.map((key) => [key, resetOp?.outcomes[key] ?? {}])),
    },
    stepOutcomes: {
      [advancedOutcome]: payloadShapes.advancedShape,
      [closedOutcome]: payloadShapes.closedOutcomeShape,
      ...Object.fromEntries(stepFailOutcomes.map((key) => [key, stepOp?.outcomes[key] ?? {}])),
    },
  };
}

export type { ResolvedInteractiveShapes };
export { resolveInteractiveShapes };
