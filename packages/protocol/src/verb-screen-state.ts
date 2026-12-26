import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireString } from "./result-field-readers.ts";
import type { VerbShape as ScreenStateVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly screenState: ScreenStateVerbShape<ScreenStateArguments, ScreenStateResult>;
  }
}

export const SCREEN_STATES = ["prompt", "working", "question", "approval", "menu", "unknown"] as const;
export type ScreenVerdict = (typeof SCREEN_STATES)[number];
export type ScreenStateArguments =
  | { readonly seat: string }
  | { readonly provider: string; readonly frame: string };

/** An observation only: never a lock, input authorization or promise about a later frame. */
export interface ScreenStateResult {
  readonly state: ScreenVerdict;
}

export function parseScreenState(args: JsonObject | undefined): ParseResult<ScreenStateArguments> {
  const fields = argumentsOf(args);
  if (fields.seat !== undefined) {
    if (fields.provider !== undefined || fields.frame !== undefined) {
      return malformed("screenState takes either seat or provider and frame");
    }
    const seat = requireStringField(fields, "seat");
    if (!seat.ok) {
      return seat;
    }
    return ok({ seat: seat.value });
  }
  const provider = requireStringField(fields, "provider");
  if (!provider.ok) {
    return provider;
  }
  const frame = requireStringField(fields, "frame");
  if (!frame.ok) {
    return frame;
  }
  return ok({ provider: provider.value, frame: frame.value });
}

export function readScreenStateResult(result: JsonValue): ParseResult<ScreenStateResult> {
  const fields = objectOf(result);
  if (!fields.ok) {
    return fields;
  }
  const state = requireString(fields.value, "state");
  if (!state.ok) {
    return state;
  }
  const known = SCREEN_STATES.find((value) => value === state.value);
  return ok({ state: known ?? "unknown" });
}

export const SCREEN_STATE_VERB: VerbSpec<ScreenStateArguments, ScreenStateResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  isTargetOptional: true,
  capability: "screen-state",
  addedCapabilities: [{ capability: "screen-state", place: 31, optIn: undefined }],
  parseArguments: parseScreenState,
  readResult: readScreenStateResult,
};
