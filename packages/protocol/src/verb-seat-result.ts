import {
  argumentsOf,
  isJsonObjectValue,
  requireStringField,
  strictOptionalStringField,
} from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  memberOrUnknown,
  numberOrUndefined,
  objectOf,
  requireNumber,
  requireString,
  stringOrUndefined,
} from "./result-field-readers.ts";
import { isSeatEpisodeId } from "./seat-episode-id.ts";
import { DONE_VERB, type DoneArguments, type DoneResult, SEAT_DONE_CAPABILITY } from "./verb-done.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `result`: how one run of a seat ended, read by the seat's name or by the run's `seat_<episode>` id. Reads are
 * durable and consume nothing: the same question asked twice gets the same answer. Behind `seat-done`.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly result: VerbShape<ResultArguments, SeatResult>;
  }
}

const RESULT_STATES: readonly SeatResultState[] = ["running", "done", "exited", "unknown"];

function parseResult(args: JsonObject | undefined): ParseResult<ResultArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const episode = strictOptionalStringField(present, "episode");
  if (!episode.ok) {
    return episode;
  }
  if (episode.value !== undefined && !isSeatEpisodeId(episode.value)) {
    return malformed("result episode must be a seat_<episode> id");
  }
  return ok({ seat: seat.value, episode: episode.value });
}

function readEnd(value: JsonValue | undefined): RunEnd | undefined {
  if (!isJsonObjectValue(value)) {
    return undefined;
  }
  return {
    reason: stringOrUndefined(value, "reason") ?? "unknown",
    at: numberOrUndefined(value, "at"),
    exitCode: numberOrUndefined(value, "exitCode"),
    signal: stringOrUndefined(value, "signal"),
  };
}

function readDone(shape: JsonObject, base: RunRef): ParseResult<SeatResult> {
  const result = requireString(shape, "result");
  if (!result.ok) {
    return result;
  }
  const doneAt = requireNumber(shape, "doneAt");
  if (!doneAt.ok) {
    return doneAt;
  }
  return ok({
    ...base,
    state: "done",
    result: result.value,
    doneAt: doneAt.value,
    workId: stringOrUndefined(shape, "workId"),
  });
}

function readSeatResult(result: JsonValue): ParseResult<SeatResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const base: RunRef = { seat: seat.value, episode: stringOrUndefined(shape.value, "episode") };
  const state = memberOrUnknown(shape.value, "state", { members: RESULT_STATES });
  switch (state) {
    case "done":
      return readDone(shape.value, base);
    case "running":
      return ok({
        ...base,
        state,
        workId: stringOrUndefined(shape.value, "workId"),
        lastRefusal: stringOrUndefined(shape.value, "lastRefusal"),
      });
    case "exited":
      return ok({ ...base, state, end: readEnd(shape.value.end) });
    default:
      return ok({ ...base, state: "unknown", reason: stringOrUndefined(shape.value, "reason") });
  }
}

export interface ResultArguments {
  /** The seat the run belongs to. A renamed running seat answers to its new name. */
  readonly seat: string;
  /** One run of it, as `seat_<episode>`; absent, its current run, or its latest when none runs. */
  readonly episode?: string | undefined;
}

export type SeatResultState = "running" | "done" | "exited" | "unknown";

/** Which run an answer is about. `episode` is absent only for an `unknown` that found no run. */
export interface RunRef {
  readonly seat: string;
  readonly episode: string | undefined;
}

/** How a run ended without a Done, as seatd recorded it: its end reason, when, and its exit code or signal. */
export interface RunEnd {
  /** `natural`, `signaled`, `killed`, `spawnFailed`, `faultTruncated` or `daemonShutdown`, as recorded. */
  readonly reason: string;
  readonly at: number | undefined;
  readonly exitCode: number | undefined;
  readonly signal: string | undefined;
}

/**
 * One run's answer. `running`: live, with no Done; its current work id, and the last Done it refused, if any.
 * `done`: the result as first recorded, even while the run's exit is still on its way. `exited`: ended without a
 * Done. `unknown`: no such run of this seat, or nothing seatd can say of it; seatd never guesses an end.
 */
export type SeatResult =
  | (RunRef & {
      readonly state: "running";
      readonly workId: string | undefined;
      readonly lastRefusal: string | undefined;
    })
  | (RunRef & {
      readonly state: "done";
      readonly result: string;
      readonly doneAt: number;
      readonly workId: string | undefined;
    })
  | (RunRef & { readonly state: "exited"; readonly end: RunEnd | undefined })
  | (RunRef & { readonly state: "unknown"; readonly reason: string | undefined });

/** Any principal reads any seat's runs; an attach token, only its own seat's. */
export const RESULT_VERB: VerbSpec<ResultArguments, SeatResult> = {
  access: {
    callers: "everyone",
    attach: "ownSeat",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SEAT_DONE_CAPABILITY,
  parseArguments: parseResult,
  readResult: readSeatResult,
};

/** `done` and `result`, behind `seat-done`, as the protocol's table spreads them. */
export const SEAT_DONE_VERBS: {
  readonly done: VerbSpec<DoneArguments, DoneResult>;
  readonly result: VerbSpec<ResultArguments, SeatResult>;
} = { done: DONE_VERB, result: RESULT_VERB };
