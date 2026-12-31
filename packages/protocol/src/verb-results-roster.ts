import { readChangedScope, type ScopedSeat } from "./changed-scope.ts";
import type { IsolationSummary } from "./isolation.types.ts";
import { readIsolation } from "./isolation-summary.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  booleanOrUndefined,
  eachOf,
  memberOrUnknown,
  numberOrUndefined,
  type OrUnknown,
  objectOf,
  requireNumber,
  requireString,
  stringOrUndefined,
} from "./result-field-readers.ts";
import { readSeatClassificationFields, type SeatClassificationResult } from "./seat-classification.ts";
import { readSeatLaunchSection, type SeatLaunchSection } from "./seat-launch.ts";
import { STATUS_ACTIVITY_STATES } from "./verb-results-status.ts";

/** The assessed state a row carries, absent from an older daemon and for a seat with no reading. */
function readAssessed(row: JsonObject): SeatRow["activity"] | undefined {
  if (row.assessedActivity === undefined || row.assessedActivity === null) {
    return undefined;
  }
  return memberOrUnknown(row, "assessedActivity", { members: STATUS_ACTIVITY_STATES });
}

function readSeatRow(row: JsonValue): ParseResult<SeatRow> {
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
  const classification = readSeatClassificationFields(shape.value);
  if (!classification.ok) {
    return classification;
  }
  const lastOutputAt = numberOrUndefined(shape.value, "lastOutputAt");
  const silenceMs = numberOrUndefined(shape.value, "silenceMs");
  return ok({
    isolation: readIsolation(shape.value.isolation),
    launch: readSeatLaunchSection(shape.value),
    seat: seat.value,
    pid: pid.value,
    episodeLabel: stringOrUndefined(shape.value, "episodeLabel"),
    hasExited: booleanOrUndefined(shape.value, "exited") ?? false,
    exitCode: numberOrUndefined(shape.value, "exitCode"),
    signal: numberOrUndefined(shape.value, "signal"),
    workDir: stringOrUndefined(shape.value, "workDir"),
    group: stringOrUndefined(shape.value, "group"),
    activity: memberOrUnknown(shape.value, "activity", { members: STATUS_ACTIVITY_STATES }),
    work: stringOrUndefined(shape.value, "work"),
    isPipe: stringOrUndefined(shape.value, "io") === "pipe",
    launchedAs: stringOrUndefined(shape.value, "launchedAs"),
    inbox: stringOrUndefined(shape.value, "inbox"),
    assessedActivity: readAssessed(shape.value),
    hostSession: stringOrUndefined(shape.value, "hostSession"),
    requester: stringOrUndefined(shape.value, "requester"),
    id: stringOrUndefined(shape.value, "id"),
    ...(lastOutputAt !== undefined && { lastOutputAt }),
    ...(silenceMs !== undefined && { silenceMs }),
    ...classification.value,
    ...readChangedScope(shape.value),
  });
}

export interface AliveResult {
  readonly isAlive: boolean;
}

/**
 * One row of `list` (`server/Dispatch.kt:1276-1290`), and the fields the port appended after the legacy's
 * (docs/agent-integration.md): where the seat works, its resource group, what it is doing, and the work it is part of.
 */
export interface SeatRow extends SeatClassificationResult, ScopedSeat {
  readonly launch?: SeatLaunchSection | undefined;
  readonly isolation?: IsolationSummary | undefined;
  readonly seat: string;
  readonly pid: number;
  readonly episodeLabel: string | undefined;
  readonly hasExited: boolean;
  readonly exitCode: number | undefined;
  readonly signal: number | undefined;
  /** The absolute folder the seat's program was launched in; undefined from a daemon that does not say. */
  readonly workDir: string | undefined;
  /** The seat's resource group, when it has one. */
  readonly group: string | undefined;
  /** The state `status` reports for the seat; `unknown` without evidence, from an older daemon, or for a state this build cannot name. */
  readonly activity: OrUnknown<(typeof STATUS_ACTIVITY_STATES)[number]>;
  /** The seat's work label, behind `work-label`, when it has one; never guessed from the seat's name. */
  readonly work: string | undefined;
  /**
   * Behind `pipe-seats`: the seat's program keeps its caller's input and output, so it has no screen and takes no
   * typing (docs/architecture.md). The row carries `io: "pipe"`; false for every other seat and from an older daemon.
   */
  readonly isPipe: boolean;
  /**
   * The name a seat renamed while its process runs was launched under, which its process carries in `SEATD_SEAT` and
   * which still reaches it and stays held against every other seat. Undefined for a seat called what it was launched
   * as, and from an older daemon.
   */
  readonly launchedAs: string | undefined;
  /**
   * The absolute path of the seat's turn-inbox socket, under the name this row shows as `seat` (a renamed seat's is its
   * alias link), appended after every field above (docs/harness-profiles.md). Undefined for a seat with none (a pipe seat, one
   * whose program has no input box, an exited one) and from an older daemon.
   */
  readonly inbox?: string | undefined;
  /**
   * What the daemon assessed the seat to be doing, `unknown` included, appended after every field above. The legacy
   * `activity` reports an unknown assessment as `working`, as protocol 1 clients know four states only; this field
   * does not. Absent from an older daemon and for a seat with no reading, and then `activity` is all a client has.
   */
  readonly assessedActivity?: SeatRow["activity"] | undefined;
  /**
   * Behind `pipe-seats`: Claude Desktop's id for the Code session that started a pipe seat, `local_` and a uuid, which
   * a verb may name in place of the seat. Appended last; undefined for every other seat and from an older daemon.
   */
  readonly hostSession?: string | undefined;
  /**
   * The principal that spawned this seat, such as `seat:<parent>` when spawned from another seat. Appended last;
   * undefined for seats without a recorded requester and from an older daemon.
   */
  readonly requester?: string | undefined;
  /**
   * Stable episode-scoped identifier (`seat_<episode>`) accepted wherever a seat name is while this generation lives.
   * Appended after `requester`; undefined for a seat before its episode opens and from an older daemon.
   */
  readonly id?: string | undefined;
  /**
   * Epoch milliseconds when this active seat last produced output; undefined when no output has been observed, after
   * exit, or from an older daemon.
   */
  readonly lastOutputAt?: number | undefined;
  /**
   * Elapsed milliseconds since this active seat last produced output (or opened); undefined after exit or from an
   * older daemon.
   */
  readonly silenceMs?: number | undefined;
}

/**
 * The activity a roster shows for a row: the assessed state when the daemon sent one, so a seat assessed unknown
 * reads as unknown and not as working, else the legacy `activity`, as from a daemon built before the field.
 */
export function activityOfRow(row: SeatRow): SeatRow["activity"] {
  return row.assessedActivity ?? row.activity;
}

/**
 * Every name the listed seats hold: the one each is called by, and the one a renamed seat was launched under, which
 * the daemon still holds. A new seat's name is counted past all of them, or the daemon refuses it as taken.
 */
export function namesHeldBy(seats: readonly SeatRow[]): ReadonlySet<string> {
  const held = new Set<string>();
  for (const row of seats) {
    held.add(row.seat);
    if (row.launchedAs !== undefined) {
      held.add(row.launchedAs);
    }
  }
  return held;
}

export interface ListResult {
  readonly seats: readonly SeatRow[];
}

/** `{quiesced:true}`, with `forced:true` added when the deadline passed (`server/Dispatch.kt:1365-1367`). */
export interface QuiesceResult {
  readonly isQuiesced: true;
  readonly isForced: boolean | undefined;
}

export function readAliveResult(result: JsonValue): ParseResult<AliveResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  return ok({ isAlive: booleanOrUndefined(shape.value, "alive") ?? false });
}

export function readListResult(result: JsonValue): ParseResult<ListResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seats = eachOf(shape.value, "seats", { read: readSeatRow });
  if (!seats.ok) {
    return seats;
  }
  return ok({ seats: seats.value });
}

export function readQuiesceResult(result: JsonValue): ParseResult<QuiesceResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  if (shape.value.quiesced !== true) {
    return malformed("reply has no quiesced");
  }
  return ok({ isQuiesced: true, isForced: booleanOrUndefined(shape.value, "forced") });
}
