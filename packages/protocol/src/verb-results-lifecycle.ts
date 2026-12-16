import type { JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  objectOf,
  requireBoolean,
  requireNumber,
  requireString,
  requireStringArray,
} from "./result-field-readers.ts";
import type { KillResult } from "./verb-results-seat-input.ts";
import {
  extensionFieldsOf,
  launchedEpisodeOf,
  SPAWN_RESULT_KEYS,
  type SpawnResult,
} from "./verb-results-spawn.ts";

/** The keys `start`, `resume` and `restart` carry for the core. */
const START_RESULT_KEYS: readonly string[] = Object.freeze([...SPAWN_RESULT_KEYS, "wakeSent", "warnings"]);

function readRecoveredSeat(row: JsonValue): ParseResult<RecoveredSeat> {
  const shape = objectOf(row);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const pid = requireNumber(shape.value, "pid");
  if (!pid.ok) {
    return pid;
  }
  const isWakeSent = requireBoolean(shape.value, "wakeSent");
  if (!isWakeSent.ok) {
    return isWakeSent;
  }
  // A daemon sends `warnings` only for a seat whose start warned, and one before it never does.
  if (!("warnings" in shape.value)) {
    return ok({ seat: seat.value, pid: pid.value, isWakeSent: isWakeSent.value });
  }
  const warnings = requireStringArray(shape.value, "warnings");
  if (!warnings.ok) {
    return warnings;
  }
  return ok({ seat: seat.value, pid: pid.value, isWakeSent: isWakeSent.value, warnings: warnings.value });
}

function readRecoverFailure(row: JsonValue): ParseResult<RecoverFailure> {
  const shape = objectOf(row);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const reason = requireString(shape.value, "reason");
  if (!reason.ok) {
    return reason;
  }
  return ok({ seat: seat.value, reason: reason.value });
}

/** `{seat,updated}`. `updated` is false on a seat's first declaration (§3.2). */
export interface DeclareResult {
  readonly seat: string;
  readonly isUpdated: boolean;
}

/** `{seat,removed}`. */
export interface UndeclareResult {
  readonly seat: string;
  readonly isRemoved: boolean;
}

/**
 * What `start`, `resume` and `restart` answer: `spawn`'s shape, plus the two things §3.3 says the
 * result carries. A wake that could not be written is `isWakeSent: false`, never a failed verb. The
 * daemon always sends both, so a reply without either is one this build cannot read.
 */
export interface StartResult extends SpawnResult {
  /** Shell seats are never woken, so it is false for them. */
  readonly isWakeSent: boolean;
  readonly warnings: readonly string[];
}

export interface RecoveredSeat {
  readonly seat: string;
  readonly pid: number;
  /** As `start`'s: false when the wake could not be written, and for a shell seat (§3.3). */
  readonly isWakeSent: boolean;
  /** As `start`'s warnings, sent only for a seat whose start warned; absent from an older daemon's reply. */
  readonly warnings?: readonly string[];
}

export interface RecoverFailure {
  readonly seat: string;
  readonly reason: string;
}

/** One seat's failure never stops the rest, so a recovery reports both lists (§2.5). */
export interface RecoverResult {
  readonly recovered: readonly RecoveredSeat[];
  readonly failed: readonly RecoverFailure[];
}

export function readDeclareResult(result: JsonValue): ParseResult<DeclareResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const isUpdated = requireBoolean(shape.value, "updated");
  if (!isUpdated.ok) {
    return isUpdated;
  }
  return ok({ seat: seat.value, isUpdated: isUpdated.value });
}

export function readUndeclareResult(result: JsonValue): ParseResult<UndeclareResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const isRemoved = requireBoolean(shape.value, "removed");
  if (!isRemoved.ok) {
    return isRemoved;
  }
  return ok({ seat: seat.value, isRemoved: isRemoved.value });
}

/**
 * `start`, `resume` and `restart` all answer `spawn`'s shape, with the wake and the warnings, which the
 * daemon always sends, and any extension's fields after them.
 */
export function readStartResult(result: JsonValue): ParseResult<StartResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const pid = requireNumber(shape.value, "pid");
  if (!pid.ok) {
    return pid;
  }
  const token = requireString(shape.value, "token");
  if (!token.ok) {
    return token;
  }
  const isWakeSent = requireBoolean(shape.value, "wakeSent");
  if (!isWakeSent.ok) {
    return isWakeSent;
  }
  const warnings = requireStringArray(shape.value, "warnings");
  if (!warnings.ok) {
    return warnings;
  }
  return ok({
    seat: seat.value,
    pid: pid.value,
    token: token.value,
    episode: launchedEpisodeOf(shape.value),
    extensionFields: extensionFieldsOf(shape.value, START_RESULT_KEYS),
    isWakeSent: isWakeSent.value,
    warnings: warnings.value,
  });
}

/**
 * `stop` answers `kill`'s shape. As a fleet verb its `killed` is required, where the legacy `kill` reader
 * defaults a missing one to false.
 */
export function readStopResult(result: JsonValue): ParseResult<KillResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const isKilled = requireBoolean(shape.value, "killed");
  if (!isKilled.ok) {
    return isKilled;
  }
  return ok({ isKilled: isKilled.value });
}

export function readRecoverResult(result: JsonValue): ParseResult<RecoverResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const recoveredRows = shape.value.recovered;
  if (!Array.isArray(recoveredRows)) {
    return malformed("reply has no recovered");
  }
  const failedRows = shape.value.failed;
  if (!Array.isArray(failedRows)) {
    return malformed("reply has no failed");
  }
  const recovered: RecoveredSeat[] = [];
  for (const row of recoveredRows) {
    const parsed = readRecoveredSeat(row);
    if (!parsed.ok) {
      return parsed;
    }
    recovered.push(parsed.value);
  }
  const failed: RecoverFailure[] = [];
  for (const row of failedRows) {
    const parsed = readRecoverFailure(row);
    if (!parsed.ok) {
      return parsed;
    }
    failed.push(parsed.value);
  }
  return ok({ recovered, failed });
}
