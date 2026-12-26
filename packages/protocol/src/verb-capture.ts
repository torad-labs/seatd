import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireString } from "./result-field-readers.ts";
import type { VerbShape as CaptureVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly capture: CaptureVerbShape<CaptureArguments, CaptureResult>;
  }
}

const CAPABILITY_PLACE = 15;

export const CAPTURE_CAPABILITY = "capture-scrollback";
export const DEFAULT_CAPTURE_LINES = 1000;
export const MAX_CAPTURE_LINES = 10_000;

export interface CaptureArguments {
  readonly seat: string;
  readonly lines: number;
}

export interface CaptureResult {
  readonly text: string;
  readonly isTruncated: boolean;
}

/** Capture physical rows from retained history and the visible screen, newest rows first selected. */
export function parseCapture(args: JsonObject | undefined): ParseResult<CaptureArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const lines = present.lines ?? DEFAULT_CAPTURE_LINES;
  if (typeof lines !== "number" || !Number.isInteger(lines) || lines < 1 || lines > MAX_CAPTURE_LINES) {
    return malformed(`capture lines must be an integer from 1 to ${MAX_CAPTURE_LINES}`);
  }
  return ok({ seat: seat.value, lines });
}

export function readCaptureResult(result: JsonValue): ParseResult<CaptureResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const text = requireString(shape.value, "text");
  if (!text.ok) {
    return text;
  }
  if (typeof shape.value.isTruncated !== "boolean") {
    return malformed("capture isTruncated must be a boolean");
  }
  return ok({ text: text.value, isTruncated: shape.value.isTruncated });
}

export const CAPTURE_VERB: VerbSpec<CaptureArguments, CaptureResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "watch",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: CAPTURE_CAPABILITY,
  addedCapabilities: [{ capability: CAPTURE_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseCapture,
  readResult: readCaptureResult,
};
