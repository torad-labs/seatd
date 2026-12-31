import {
  type Controller,
  type Effect,
  type Fields,
  type Reducer,
  reduce,
  type Shape,
} from "@seatd/program/program";
import { defaultValueForFieldSchema } from "./organism-branch.policy.ts";

const RESERVED_HARNESS_STATE_KEYS: ReadonlySet<string> = new Set<string>([
  "subject",
  "epoch",
  "observationVersion",
  "validObservation",
  "versions",
  "pages",
]);

interface AutoParticipantWiring {
  readonly handledTurnEvents: ReadonlySet<string>;
  readonly participantRules: readonly Controller[];
  readonly failureEvents: readonly string[];
  readonly extraEffects: Readonly<Record<string, Effect>>;
  readonly extraEmits: Readonly<Record<string, Shape>>;
  readonly autoReducers: readonly Reducer[];
  readonly autoInitial: Fields;
  readonly extraLimit: number;
  readonly stepReads: Readonly<Record<string, string>>;
}

interface AutoParticipantContext {
  readonly maxSteps: number;
  readonly worldId: string;
  readonly stepAction: string;
  readonly stepCap?: string;
  readonly readyOutcome: string;
  readonly advancedOutcome: string;
  readonly closedOutcome: string;
  readonly entryInput: Shape;
  readonly readyShape: Shape;
  readonly advancedShape: Shape;
  readonly closedShape: Shape;
  readonly stepInput: Shape;
  readonly baseStepReads: Readonly<Record<string, string>>;
  readonly gradingInputShape: Shape;
  readonly gradingReads: Readonly<Record<string, string>>;
  readonly sealedFields: ReadonlySet<string>;
}

function buildAutoPatchForShape(
  id: string,
  when: string,
  options: { readonly shape: Shape; readonly sealedFields: ReadonlySet<string> },
): Reducer | undefined {
  const patch: Record<string, string> = {};
  for (const key of Object.keys(options.shape)) {
    if (!(RESERVED_HARNESS_STATE_KEYS.has(key) || options.sealedFields.has(key))) {
      patch[key] = key;
    }
  }
  if (Object.keys(patch).length === 0) {
    return undefined;
  }
  return reduce({ id, when }, patch);
}

function collectMappedDefaults(
  shape: Shape,
  reads: Readonly<Record<string, string>>,
  options: { readonly target: Record<string, Fields[string]>; readonly sealedFields: ReadonlySet<string> },
): void {
  for (const [param, fieldSchema] of Object.entries(shape)) {
    const stateKey = reads[param] ?? param;
    if (
      !(
        RESERVED_HARNESS_STATE_KEYS.has(stateKey) ||
        options.sealedFields.has(stateKey) ||
        Object.hasOwn(options.target, stateKey)
      )
    ) {
      options.target[stateKey] = defaultValueForFieldSchema(fieldSchema, stateKey);
    }
  }
}

function collectShapeDefaults(
  shape: Shape,
  target: Record<string, Fields[string]>,
  options: { readonly sealedFields: ReadonlySet<string> },
): void {
  for (const [key, fieldSchema] of Object.entries(shape)) {
    if (
      !(RESERVED_HARNESS_STATE_KEYS.has(key) || options.sealedFields.has(key) || Object.hasOwn(target, key))
    ) {
      target[key] = defaultValueForFieldSchema(fieldSchema, key);
    }
  }
}

function buildContextAutoInitial(ctx: AutoParticipantContext): Record<string, Fields[string]> {
  const autoInitial: Record<string, Fields[string]> = {};
  const sealOpts = { sealedFields: ctx.sealedFields };
  collectShapeDefaults(ctx.entryInput, autoInitial, sealOpts);
  collectShapeDefaults(ctx.readyShape, autoInitial, sealOpts);
  collectShapeDefaults(ctx.advancedShape, autoInitial, sealOpts);
  collectShapeDefaults(ctx.closedShape, autoInitial, sealOpts);
  collectMappedDefaults(ctx.gradingInputShape, ctx.gradingReads, {
    target: autoInitial,
    sealedFields: ctx.sealedFields,
  });
  return autoInitial;
}

function buildContextAutoReducers(
  ctx: AutoParticipantContext,
  extraEntries: readonly (Reducer | undefined)[] = [],
): readonly Reducer[] {
  return [
    buildAutoPatchForShape("auto.ready", ctx.readyOutcome, {
      shape: ctx.readyShape,
      sealedFields: ctx.sealedFields,
    }),
    buildAutoPatchForShape("auto.advanced", ctx.advancedOutcome, {
      shape: ctx.advancedShape,
      sealedFields: ctx.sealedFields,
    }),
    ...extraEntries,
    buildAutoPatchForShape("auto.closed", ctx.closedOutcome, {
      shape: ctx.closedShape,
      sealedFields: ctx.sealedFields,
    }),
  ].filter((entry): entry is Reducer => entry !== undefined);
}

export type { AutoParticipantContext, AutoParticipantWiring };
export {
  buildAutoPatchForShape,
  buildContextAutoInitial,
  buildContextAutoReducers,
  collectMappedDefaults,
  collectShapeDefaults,
  RESERVED_HARNESS_STATE_KEYS,
};
