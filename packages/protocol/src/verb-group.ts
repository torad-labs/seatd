import { argumentsOf, isJsonObjectValue, rawField, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type ResourceUse, readResourceUse } from "./resource-use.ts";
import { objectOf, requireBoolean, requireString } from "./result-field-readers.ts";
import { SEAT_GROUPS_CAPABILITY } from "./seat-placement.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `groupSet` and `groupStatus`, whole: what each takes and answers, their lines in the verb set's types and their
 * specs (28-seat-groups.md). A group is a set of seats whose scopes the host contains together; these set the group's
 * caps and read what it uses. `slice` is the host's name for that containment: on Linux, the systemd user slice.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly groupSet: VerbShape<GroupSetArguments, GroupSetResult>;
    readonly groupStatus: VerbShape<GroupStatusArguments, GroupStatusResult>;
  }
}

const CAPABILITY_PLACE = 28;

/** The caps a reply reads, in the order it names them. */
const CAP_KEYS = ["memoryHigh", "memoryMax", "cpuQuota", "tasksMax", "cpuWeight", "ioWeight"] as const;

interface GroupSetArguments {
  readonly group: string;
  /** The caps to set, as sent: an amount, or `none` to remove one. A cap left out is not changed. */
  readonly caps: JsonObject;
}

interface GroupStatusArguments {
  readonly group: string;
}

/**
 * A group's caps as its containment holds them: memory in bytes, `cpuQuota` in percent of one CPU, `tasksMax` a count,
 * the weights from 1 to 10000. Null is no cap, and for a weight the default of 100.
 */
type GroupCaps = { readonly [Key in (typeof CAP_KEYS)[number]]: number | null };

interface GroupSetResult {
  readonly group: string;
  /** The host's name for the group's containment: on Linux, the user slice its seats run in. */
  readonly slice: string;
  readonly caps: GroupCaps;
}

/** One seat scope inside the group, or a group nested in it. */
interface GroupSeat {
  /** The seat this daemon runs in the scope; absent for a scope no seat of this daemon's holds. */
  readonly seat?: string;
  /** The group that holds the scope: this group, or one nested in it. */
  readonly group: string;
  readonly scope: string;
}

/** What the group uses, the figures of all its seats together, and the caps it holds. */
interface GroupStatusResult extends ResourceUse {
  readonly group: string;
  readonly slice: string;
  /** Whether the group's containment is running. A group no seat ever ran in has none, and reads zero use. */
  readonly isActive: boolean;
  readonly caps: GroupCaps;
  readonly seats: readonly GroupSeat[];
}

function parseGroupSet(args: JsonObject | undefined): ParseResult<GroupSetArguments> {
  const present = argumentsOf(args);
  const group = requireStringField(present, "group");
  if (!group.ok) {
    return group;
  }
  const caps = rawField(present, "caps");
  if (!isJsonObjectValue(caps)) {
    return malformed("caps must be an object");
  }
  return ok({ group: group.value, caps });
}

function parseGroupStatus(args: JsonObject | undefined): ParseResult<GroupStatusArguments> {
  const group = requireStringField(argumentsOf(args), "group");
  if (!group.ok) {
    return group;
  }
  return ok({ group: group.value });
}

function readCaps(reply: JsonObject): ParseResult<GroupCaps> {
  const raw = reply.caps;
  if (!isJsonObjectValue(raw)) {
    return malformed("reply has no caps");
  }
  const caps: Partial<Record<(typeof CAP_KEYS)[number], number | null>> = {};
  for (const key of CAP_KEYS) {
    const value = raw[key];
    if (value !== null && typeof value !== "number") {
      return malformed(`reply has no ${key}`);
    }
    caps[key] = value;
  }
  return ok({
    memoryHigh: caps.memoryHigh ?? null,
    memoryMax: caps.memoryMax ?? null,
    cpuQuota: caps.cpuQuota ?? null,
    tasksMax: caps.tasksMax ?? null,
    cpuWeight: caps.cpuWeight ?? null,
    ioWeight: caps.ioWeight ?? null,
  });
}

function readSeat(value: JsonValue): ParseResult<GroupSeat> {
  const shape = objectOf(value);
  if (!shape.ok) {
    return shape;
  }
  const group = requireString(shape.value, "group");
  if (!group.ok) {
    return group;
  }
  const scope = requireString(shape.value, "scope");
  if (!scope.ok) {
    return scope;
  }
  const { seat } = shape.value;
  if (seat === undefined || seat === null) {
    return ok({ group: group.value, scope: scope.value });
  }
  if (typeof seat !== "string") {
    return malformed("reply has no valid seat");
  }
  return ok({ seat, group: group.value, scope: scope.value });
}

function readSeats(reply: JsonObject): ParseResult<readonly GroupSeat[]> {
  const raw = reply.seats;
  if (!Array.isArray(raw)) {
    return malformed("reply has no seats");
  }
  const seats: GroupSeat[] = [];
  for (const element of raw) {
    const seat = readSeat(element);
    if (!seat.ok) {
      return seat;
    }
    seats.push(seat.value);
  }
  return ok(seats);
}

/** The group and the host's name for it, which both replies open with. */
function readNamed(
  result: JsonValue,
): ParseResult<{ readonly reply: JsonObject; readonly group: string; readonly slice: string }> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const group = requireString(shape.value, "group");
  if (!group.ok) {
    return group;
  }
  const slice = requireString(shape.value, "slice");
  if (!slice.ok) {
    return slice;
  }
  return ok({ reply: shape.value, group: group.value, slice: slice.value });
}

function readGroupSetResult(result: JsonValue): ParseResult<GroupSetResult> {
  const named = readNamed(result);
  if (!named.ok) {
    return named;
  }
  const caps = readCaps(named.value.reply);
  if (!caps.ok) {
    return caps;
  }
  return ok({ group: named.value.group, slice: named.value.slice, caps: caps.value });
}

function readGroupStatusResult(result: JsonValue): ParseResult<GroupStatusResult> {
  const named = readNamed(result);
  if (!named.ok) {
    return named;
  }
  const { reply, group, slice } = named.value;
  const isActive = requireBoolean(reply, "isActive");
  if (!isActive.ok) {
    return isActive;
  }
  const use = readResourceUse(reply);
  if (!use.ok) {
    return use;
  }
  const caps = readCaps(reply);
  if (!caps.ok) {
    return caps;
  }
  const seats = readSeats(reply);
  if (!seats.ok) {
    return seats;
  }
  return ok({
    group,
    slice,
    isActive: isActive.value,
    ...use.value,
    caps: caps.value,
    seats: seats.value,
  });
}

/** The host and the roles set a group's caps; it names no seat. It adds `seat-groups` to the hello. */
const GROUP_SET_VERB: VerbSpec<GroupSetArguments, GroupSetResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "partitioned",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  targetArgument: undefined,
  capability: SEAT_GROUPS_CAPABILITY,
  addedCapabilities: [{ capability: SEAT_GROUPS_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseGroupSet,
  readResult: readGroupSetResult,
};

/** The host and the roles read a group's use; it names no seat. */
const GROUP_STATUS_VERB: VerbSpec<GroupStatusArguments, GroupStatusResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: undefined,
  capability: SEAT_GROUPS_CAPABILITY,
  parseArguments: parseGroupStatus,
  readResult: readGroupStatusResult,
};

export type {
  GroupCaps,
  GroupSeat,
  GroupSetArguments,
  GroupSetResult,
  GroupStatusArguments,
  GroupStatusResult,
};
export {
  GROUP_SET_VERB,
  GROUP_STATUS_VERB,
  parseGroupSet,
  parseGroupStatus,
  readGroupSetResult,
  readGroupStatusResult,
};
