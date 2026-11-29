import { err, ok, type Result } from "./result.ts";

declare const seatGroupBrand: unique symbol;

/**
 * One or more runs of lower-case letters, digits and `_`, joined by single dashes: a group's dashes are its nesting,
 * so a leading, trailing or doubled one names no group. Upper case, dots and escapes are left out so that a host can
 * name a group's containment by its name with nothing changed.
 */
const GROUP_PATTERN = /^[a-z0-9_]+(?:-[a-z0-9_]+)*$/u;
/** The longest a group's name may be, far below the 255 characters a host's name for it may take. */
const MAX_LENGTH = 64;

function isSeatGroup(raw: string): raw is SeatGroup {
  return raw.length <= MAX_LENGTH && GROUP_PATTERN.test(raw);
}

/**
 * A named set of seats whose scopes the host contains together (28-seat-groups.md). A group nests by the dashes in
 * its name, so group `a-b` runs inside group `a`, and `a`'s caps hold both.
 */
export type SeatGroup = string & { readonly [seatGroupBrand]: "SeatGroup" };

/** The longest a group's name may be, far below the 255 characters a host's name for it may take. */
export const SEAT_GROUP_MAX_LENGTH: number = MAX_LENGTH;

/** A group's name as a caller sends it, or why it is not one. */
export function parseSeatGroup(raw: string): Result<SeatGroup, string> {
  if (isSeatGroup(raw)) {
    return ok(raw);
  }
  if (raw.length > SEAT_GROUP_MAX_LENGTH) {
    return err(`a group's name is at most ${SEAT_GROUP_MAX_LENGTH} characters (got ${raw.length})`);
  }
  return err(
    `group ${JSON.stringify(raw)} is not lower-case letters, digits and '_' in runs joined by single dashes`,
  );
}

/** The groups a group sits in, outermost first, ending with the group itself: `a-b-c` is `a`, `a-b`, `a-b-c`. */
export function groupLineage(group: SeatGroup): readonly SeatGroup[] {
  const segments = group.split("-");
  return segments.map((_segment, index) => segments.slice(0, index + 1).join("-")).filter(isSeatGroup);
}
