import { argumentsOf, strictOptionalStringArrayField, strictOptionalStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  type OrUnknown,
  objectOf,
  requireMember,
  requireNumber,
  requireString,
} from "./result-field-readers.ts";
import type { VerbShape as ActivityHistoryVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `activityHistory`, whole: what it takes and answers, its line in the verb set's types and its spec
 * (docs/agent-integration.md). The daemon records each change of the activity state `status` reports, with its time, and
 * this verb reads that record for every seat or the ones named, over the last minutes asked or all it keeps.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly activityHistory: ActivityHistoryVerbShape<ActivityHistoryArguments, ActivityHistoryResult>;
  }
}

const CAPABILITY_PLACE = 34;

const ACTIVITY_HISTORY_CAPABILITY = "activity-history";

/** The states a change enters: the ones `status` reports in its evidence. */
const HISTORY_STATES = ["working", "idle", "waiting", "dead", "unknown"] as const;

type HistoryState = OrUnknown<(typeof HISTORY_STATES)[number]>;

/** How far back the reply reaches: only the changes of the last `sinceMinutes`, or all the record keeps. */
interface HistoryWindow {
  readonly sinceMinutes?: number;
}

/** One seat, named as the verb's target, so an attach token may read its own seat. */
interface OneSeatHistoryArguments extends HistoryWindow {
  readonly seat: string;
}

/** The seats named, or every seat the daemon runs when none is. */
interface SeatsHistoryArguments extends HistoryWindow {
  readonly seats?: readonly string[];
}

type ActivityHistoryArguments = OneSeatHistoryArguments | SeatsHistoryArguments;

/** A change of a seat's activity: the state it entered, and when, in epoch milliseconds. */
interface ActivityChange {
  readonly state: HistoryState;
  readonly at: number;
}

interface SeatActivityHistory {
  readonly seat: string;
  /** When this daemon began the seat's record, in epoch milliseconds. A restart starts it again. */
  readonly since: number;
  /** The last change before the minutes asked for, still in force when they began; null when there is none. */
  readonly held: ActivityChange | null;
  /** The changes in the minutes asked for, or all the record keeps, oldest first. */
  readonly changes: readonly ActivityChange[];
}

interface ActivityHistoryResult {
  readonly seats: readonly SeatActivityHistory[];
}

function sinceMinutesOf(args: JsonObject): ParseResult<number | undefined> {
  const value = args.sinceMinutes;
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return malformed("sinceMinutes must be a positive number of minutes");
  }
  return ok(value);
}

function parseActivityHistory(args: JsonObject | undefined): ParseResult<ActivityHistoryArguments> {
  const fields = argumentsOf(args);
  const seat = strictOptionalStringField(fields, "seat");
  if (!seat.ok) {
    return seat;
  }
  const seats = strictOptionalStringArrayField(fields, "seats");
  if (!seats.ok) {
    return seats;
  }
  if (seat.value !== undefined && seats.value !== undefined) {
    return malformed("name one seat or a list of seats, not both");
  }
  const sinceMinutes = sinceMinutesOf(fields);
  if (!sinceMinutes.ok) {
    return sinceMinutes;
  }
  // An absent field is left out, never sent as undefined: the target is judged by whether its key is there.
  let window: HistoryWindow = {};
  if (sinceMinutes.value !== undefined) {
    window = { sinceMinutes: sinceMinutes.value };
  }
  if (seat.value !== undefined) {
    return ok({ ...window, seat: seat.value });
  }
  if (seats.value !== undefined) {
    return ok({ ...window, seats: seats.value });
  }
  return ok(window);
}

/** Every element of an array the daemon always sends, each read by `read`. */
function eachOf<Element>(
  raw: JsonValue | undefined,
  what: string,
  read: (value: JsonValue) => ParseResult<Element>,
): ParseResult<Element[]> {
  if (!Array.isArray(raw)) {
    return malformed(`reply has no ${what}`);
  }
  const elements: Element[] = [];
  for (const value of raw) {
    const element = read(value);
    if (!element.ok) {
      return element;
    }
    elements.push(element.value);
  }
  return ok(elements);
}

function readChange(value: JsonValue): ParseResult<ActivityChange> {
  const shape = objectOf(value);
  if (!shape.ok) {
    return shape;
  }
  const state = requireMember(shape.value, "state", { members: HISTORY_STATES });
  if (!state.ok) {
    return state;
  }
  const at = requireNumber(shape.value, "at");
  if (!at.ok) {
    return at;
  }
  return ok({ state: state.value, at: at.value });
}

function readHeld(shape: JsonObject): ParseResult<ActivityChange | null> {
  if (shape.held === null) {
    return ok(null);
  }
  if (shape.held === undefined) {
    return malformed("reply has no held");
  }
  return readChange(shape.held);
}

function readSeatHistory(value: JsonValue): ParseResult<SeatActivityHistory> {
  const shape = objectOf(value);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const since = requireNumber(shape.value, "since");
  if (!since.ok) {
    return since;
  }
  const held = readHeld(shape.value);
  if (!held.ok) {
    return held;
  }
  const changes = eachOf(shape.value.changes, "changes", readChange);
  if (!changes.ok) {
    return changes;
  }
  return ok({ seat: seat.value, since: since.value, held: held.value, changes: changes.value });
}

function readActivityHistoryResult(result: JsonValue): ParseResult<ActivityHistoryResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seats = eachOf(shape.value.seats, "seats", readSeatHistory);
  if (!seats.ok) {
    return seats;
  }
  return ok({ seats: seats.value });
}

/**
 * Its target is the one `seat` it may name, so an attach principal reads its own seat's record and is refused
 * another's, or a list of seats, or every seat.
 */
const ACTIVITY_HISTORY_VERB: VerbSpec<ActivityHistoryArguments, ActivityHistoryResult> = {
  access: {
    callers: "everyone",
    attach: "ownSeat",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  isTargetOptional: true,
  capability: ACTIVITY_HISTORY_CAPABILITY,
  addedCapabilities: [{ capability: ACTIVITY_HISTORY_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseActivityHistory,
  readResult: readActivityHistoryResult,
};

export type {
  ActivityChange,
  ActivityHistoryArguments,
  ActivityHistoryResult,
  HistoryState,
  SeatActivityHistory,
};
export { ACTIVITY_HISTORY_CAPABILITY, ACTIVITY_HISTORY_VERB, HISTORY_STATES };
