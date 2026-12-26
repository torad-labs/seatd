import { argumentsOf, requireStringField, strictOptionalStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  booleanOrUndefined,
  objectOf,
  requireNumber,
  requireString,
  stringOrUndefined,
} from "./result-field-readers.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `done`: a seat ends its own run with a final result. It names no seat: the caller's own seat token is the
 * target, and seatd closes only the run that token belongs to. The result is recorded durably by episode before
 * the run is stopped, and `result` reads it back by seat or by episode.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly done: VerbShape<DoneArguments, DoneResult>;
  }
}

/** The hello lists it when the daemon serves `done` and `result`, and `sendMessage` takes `workId`. */
const SEAT_DONE_CAPABILITY = "seat-done";
const SEAT_DONE_PLACE = 48;

/**
 * The most a final result may be, counted as the UTF-8 bytes of its JSON string without the quotes. It is the
 * limit `sendMessage` holds its stamped text to, a quarter of a frame, so a `result` reply carrying it, with its
 * other fields, always fits one frame.
 */
const DONE_RESULT_MAX_BYTES = 65_536;

/** The most a work id may be, in the same bytes. An opaque label, never text a program reads. */
const WORK_ID_MAX_BYTES = 256;

/** The two quotes `JSON.stringify` puts around a string, which the limits do not count. */
const QUOTE_BYTES = 2;

const encoder = new TextEncoder();

/** A text's size as a frame carries it: the UTF-8 bytes of its JSON string, escapes included, quotes not. */
function jsonTextBytes(text: string): number {
  return encoder.encode(JSON.stringify(text)).byteLength - QUOTE_BYTES;
}

/** Why a result cannot be recorded, as the reason slug the refusal starts with; undefined when it can. */
function resultRefusal(result: string): string | undefined {
  if (result.trim().length === 0) {
    return "result-empty: the final result has no text";
  }
  const bytes = jsonTextBytes(result);
  if (bytes > DONE_RESULT_MAX_BYTES) {
    return `result-too-large: the final result is ${bytes} bytes; the limit is ${DONE_RESULT_MAX_BYTES}`;
  }
  return undefined;
}

/** Why a work id cannot be taken, as the reason slug the refusal starts with; undefined when it can. */
function workIdRefusal(workId: string): string | undefined {
  if (workId.trim().length === 0) {
    return "work-id-blank: a work id must not be blank when given";
  }
  if (jsonTextBytes(workId) > WORK_ID_MAX_BYTES) {
    return `work-id-too-long: a work id is at most ${WORK_ID_MAX_BYTES} bytes`;
  }
  return undefined;
}

/** An optional `workId` argument: absent, or a string `workIdRefusal` accepts. */
function parseWorkId(present: JsonObject): ParseResult<string | undefined> {
  const workId = strictOptionalStringField(present, "workId");
  if (!workId.ok || workId.value === undefined) {
    return workId;
  }
  const refusal = workIdRefusal(workId.value);
  if (refusal !== undefined) {
    return malformed(refusal);
  }
  return workId;
}

function parseDone(args: JsonObject | undefined): ParseResult<DoneArguments> {
  const present = argumentsOf(args);
  const result = requireStringField(present, "result");
  if (!result.ok) {
    return result;
  }
  const refusal = resultRefusal(result.value);
  if (refusal !== undefined) {
    return malformed(refusal);
  }
  const workId = parseWorkId(present);
  if (!workId.ok) {
    return workId;
  }
  return ok({ result: result.value, workId: workId.value });
}

function readDoneResult(result: JsonValue): ParseResult<DoneResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const episode = requireString(shape.value, "episode");
  if (!episode.ok) {
    return episode;
  }
  const doneAt = requireNumber(shape.value, "doneAt");
  if (!doneAt.ok) {
    return doneAt;
  }
  return ok({
    seat: seat.value,
    episode: episode.value,
    doneAt: doneAt.value,
    workId: stringOrUndefined(shape.value, "workId"),
    isRepeated: booleanOrUndefined(shape.value, "repeated") === true,
  });
}

export interface DoneArguments {
  /** The seat's final result, as text. Never empty, and at most `DONE_RESULT_MAX_BYTES`. */
  readonly result: string;
  /**
   * The work this result answers, as the last `sendMessage` with a `workId` to this run named it. When the run has a
   * current work id, a Done is accepted only with the same one; when it has none, only without one.
   */
  readonly workId?: string | undefined;
}

/** The receipt of an accepted Done: the run it closed, when, and the work it answered. */
export interface DoneResult {
  /** The name the seat's process was launched under. */
  readonly seat: string;
  /** The run that ended, as `seat_<episode>`. */
  readonly episode: string;
  /** When the result was recorded, in ms since the epoch. */
  readonly doneAt: number;
  readonly workId: string | undefined;
  /** True when this run had already recorded a Done, whose receipt this is; nothing was recorded again. */
  readonly isRepeated: boolean;
}

/** A seat's own Done. Any principal but an attach one reaches the verb; the daemon refuses any but a seat. */
export const DONE_VERB: VerbSpec<DoneArguments, DoneResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "shared-service",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: undefined,
  capability: SEAT_DONE_CAPABILITY,
  addedCapabilities: [{ capability: SEAT_DONE_CAPABILITY, place: SEAT_DONE_PLACE, optIn: undefined }],
  parseArguments: parseDone,
  readResult: readDoneResult,
};

export {
  DONE_RESULT_MAX_BYTES,
  jsonTextBytes,
  parseWorkId,
  resultRefusal,
  SEAT_DONE_CAPABILITY,
  WORK_ID_MAX_BYTES,
  workIdRefusal,
};
