import { isJsonObjectValue, rawField } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseWorkField } from "./work-label.ts";

/**
 * Offered when `spawn`, `declare` and `start` read `group`, `spawn` reads `limits`, and the daemon serves `groupSet`
 * and `groupStatus` (28-seat-groups.md). A daemon without it ignores the two fields, so a client sends them only once
 * the hello lists this.
 */
export const SEAT_GROUPS_CAPABILITY = "seat-groups";

/**
 * Where a launch puts its seat: the group it runs in, and, for a spawn, its own caps and the work it is part of. Each
 * present only when sent.
 */
export interface SeatPlacement {
  /** The group's name as sent; whether it is a group's name is the daemon's to judge. */
  readonly group?: string;
  /** The seat's caps as sent, each judged by the daemon against its ceiling. */
  readonly limits?: JsonObject;
  /** Behind `work-label`: the seat's work label as sent, judged by the daemon (`work-label.ts`). */
  readonly work?: string;
}

/** `group` as sent: absent or null is not given, and anything but a string is refused. */
export function parseGroupField(args: JsonObject): ParseResult<string | undefined> {
  const group = rawField(args, "group");
  if (group === undefined || group === null) {
    return ok(undefined);
  }
  if (typeof group !== "string") {
    return malformed("group must be a string");
  }
  return ok(group);
}

/** A spawn's `group`, `limits` and `work`, each left out of the result when it was not sent. */
export function parseSeatPlacement(args: JsonObject): ParseResult<SeatPlacement> {
  const group = parseGroupField(args);
  if (!group.ok) {
    return group;
  }
  const work = parseWorkField(args);
  if (!work.ok) {
    return work;
  }
  const limits = rawField(args, "limits");
  if (limits !== undefined && limits !== null && !isJsonObjectValue(limits)) {
    return malformed("limits must be an object");
  }
  const placement: { group?: string; limits?: JsonObject; work?: string } = {};
  if (group.value !== undefined) {
    placement.group = group.value;
  }
  if (work.value !== undefined) {
    placement.work = work.value;
  }
  if (limits !== undefined && limits !== null) {
    placement.limits = limits;
  }
  return ok(placement);
}
