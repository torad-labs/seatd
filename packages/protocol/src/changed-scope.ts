import type { JsonObject } from "./json-value.types.ts";
import { booleanOrUndefined } from "./result-field-readers.ts";

/*
 * `changedScope`, which a `list` row, `seatInfo` and `status` carry while the seat's program runs in another scope than
 * the one the seat was started in, as `systemd-run --user --scope` moves the program it becomes. The seat runs on, and
 * its own scope's caps no longer hold the program. The daemon sends the field after every older one, and only as
 * `true`, so the reply for any other seat is what it was before the field existed.
 */

/** A seat as a reply reads: whether its program changed scope; undefined from a daemon that predates the field. */
interface ScopedSeat {
  readonly hasChangedScope?: boolean | undefined;
}

/** The `changedScope` field, to spread after a reply's last field: nothing where the program is in the seat's scope. */
function changedScopeFields(seat: ScopedSeat): JsonObject {
  if (seat.hasChangedScope === true) {
    return { changedScope: true };
  }
  return {};
}

/** What a reply's `changedScope` says of its seat. */
function readChangedScope(shape: JsonObject): ScopedSeat {
  return { hasChangedScope: booleanOrUndefined(shape, "changedScope") };
}

/** What follows a running seat's state: that its program moved out of the seat's scope into another, or nothing. */
function scopeText(seat: ScopedSeat): ", changed scope" | "" {
  if (seat.hasChangedScope === true) {
    return ", changed scope";
  }
  return "";
}

export type { ScopedSeat };
export { changedScopeFields, readChangedScope, scopeText };
