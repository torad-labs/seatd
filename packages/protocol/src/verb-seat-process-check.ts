import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  type OrUnknown,
  objectOf,
  requireMember,
  requireNullable,
  requireNumber,
  requireString,
} from "./result-field-readers.ts";
import type { VerbShape as SeatProcessCheckVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly seatProcessCheck: SeatProcessCheckVerbShape<SeatProcessCheckArguments, SeatProcessCheckResult>;
  }
}

const CAPABILITY_PLACE = 30;
const PROCESS_CHECK_STATES = ["owned", "not-owned", "unknown"] as const;
const POSITIVE_DECIMAL = /^[1-9]\d*$/u;

function isBoolean(value: JsonValue): value is boolean {
  return typeof value === "boolean";
}

/** A process's start identity, which every host writes well inside this bound, while an unbounded wire claim is refused. */
export const MAX_PROC_START_LENGTH = 32;
export const SEAT_PROCESS_CHECK_CAPABILITY = "seat-process-check";

export interface SeatProcessCheckArguments {
  readonly seat: string;
  readonly pid: number;
  readonly procStart: string;
}

export type SeatProcessCheckState = (typeof PROCESS_CHECK_STATES)[number];

export interface SeatProcessCheckResult {
  readonly seat: string;
  readonly pid: number;
  readonly procStart: string;
  /** A newer verdict is read as unknown, so callers fail closed. */
  readonly state: OrUnknown<SeatProcessCheckState>;
  /** Undefined is carried on the wire as null when membership or terminal evidence is not proven. */
  readonly isForeground: boolean | undefined;
}

export function isPositiveSafePid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isProcStart(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PROC_START_LENGTH && POSITIVE_DECIMAL.test(value);
}

export function parseSeatProcessCheck(args: JsonObject | undefined): ParseResult<SeatProcessCheckArguments> {
  const fields = argumentsOf(args);
  const seat = requireStringField(fields, "seat");
  if (!seat.ok) {
    return seat;
  }
  if (!isPositiveSafePid(fields.pid)) {
    return malformed("seatProcessCheck pid must be a positive safe integer");
  }
  if (!isProcStart(fields.procStart)) {
    return malformed(
      "seatProcessCheck procStart must be a positive decimal string of at most " +
        MAX_PROC_START_LENGTH +
        " digits",
    );
  }
  return ok({ seat: seat.value, pid: fields.pid, procStart: fields.procStart });
}

export function readSeatProcessCheckResult(result: JsonValue): ParseResult<SeatProcessCheckResult> {
  const fields = objectOf(result);
  if (!fields.ok) {
    return fields;
  }
  const seat = requireString(fields.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const pid = requireNumber(fields.value, "pid");
  if (!(pid.ok && isPositiveSafePid(pid.value))) {
    return malformed("reply has no positive safe pid");
  }
  const procStart = requireString(fields.value, "procStart");
  if (!(procStart.ok && isProcStart(procStart.value))) {
    return malformed("reply has no valid procStart");
  }
  const state = requireMember(fields.value, "state", { members: PROCESS_CHECK_STATES });
  if (!state.ok) {
    return state;
  }
  const isForeground = requireNullable(fields.value, "isForeground", { isValue: isBoolean });
  if (!isForeground.ok) {
    return isForeground;
  }
  return ok({
    seat: seat.value,
    pid: pid.value,
    procStart: procStart.value,
    state: state.value,
    isForeground: isForeground.value,
  });
}

/** An ordinary, bounded observational query; the reply grants no continuing authority over the process. */
export const SEAT_PROCESS_CHECK_VERB: VerbSpec<SeatProcessCheckArguments, SeatProcessCheckResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SEAT_PROCESS_CHECK_CAPABILITY,
  addedCapabilities: [
    { capability: SEAT_PROCESS_CHECK_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
  ],
  parseArguments: parseSeatProcessCheck,
  readResult: readSeatProcessCheckResult,
};
