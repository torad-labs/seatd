import type { JsonObject, JsonValue } from "./json-value.types.ts";

/**
 * How the seat a refusal names last ended, as the daemon recorded it. A refusal frame carries these as optional fields
 * beside its `reason`, whose sentence says the same in words; a reader that does not know them reads the frame as
 * before. Each field is present only when the daemon knows it.
 */
export interface SeatEnd {
  /** The program's exit code, when it exited on its own. */
  readonly exitCode?: number | undefined;
  /** The signal that ended the program, when one did. */
  readonly signal?: string | undefined;
  /** How the episode ended: `natural`, `signaled`, `killed`, `spawnFailed`, `daemonShutdown` or `faultTruncated`. */
  readonly end?: string | undefined;
  /** When it ended, in milliseconds since the epoch. */
  readonly endedAt?: number | undefined;
}

/** The fields a refusal frame carries for `ended`, none for a field the daemon does not know. */
export function seatEndFields(ended: SeatEnd | undefined): JsonObject {
  const fields: [string, JsonValue][] = [];
  if (ended?.exitCode !== undefined) {
    fields.push(["exitCode", ended.exitCode]);
  }
  if (ended?.signal !== undefined) {
    fields.push(["signal", ended.signal]);
  }
  if (ended?.end !== undefined) {
    fields.push(["end", ended.end]);
  }
  if (ended?.endedAt !== undefined) {
    fields.push(["endedAt", ended.endedAt]);
  }
  return Object.fromEntries(fields);
}

/** What a refusal frame says of how the seat ended: the fields it has of the right type, or undefined when none. */
export function readSeatEnd(frame: JsonObject): SeatEnd | undefined {
  const { exitCode, signal, end, endedAt } = frame;
  const ended: { -readonly [Field in keyof SeatEnd]: SeatEnd[Field] } = {};
  if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
    ended.exitCode = exitCode;
  }
  if (typeof signal === "string") {
    ended.signal = signal;
  }
  if (typeof end === "string") {
    ended.end = end;
  }
  if (typeof endedAt === "number" && Number.isFinite(endedAt)) {
    ended.endedAt = endedAt;
  }
  if (Object.keys(ended).length === 0) {
    return undefined;
  }
  return ended;
}
