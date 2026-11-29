import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";

/*
 * The user slice a group's seats run in, `app-seatd-<group>.slice` (28-seat-groups.md). systemd nests a slice by the
 * dashes in its name, which is how group `a-b` runs inside group `a`, and `a`'s caps hold both.
 */

/**
 * Every group's slice carries this prefix, so seatd caps only slices it made and never one of the user's own. Its
 * `app-` puts every group inside `app.slice`, where a seat with no group runs, so whatever the host sets on that
 * slice, a memory floor or a CPU weight, holds for grouped seats as it does for the rest.
 */
const SLICE_PREFIX = "app-seatd-";
const SLICE_SUFFIX = ".slice";

/** The user slice a group's seats run in. */
export function sliceOfGroup(group: SeatGroup): string {
  return `${SLICE_PREFIX}${group}${SLICE_SUFFIX}`;
}

/** The group whose slice this is, or undefined for a slice no group makes. */
export function groupOfSlice(slice: string): SeatGroup | undefined {
  if (!(slice.startsWith(SLICE_PREFIX) && slice.endsWith(SLICE_SUFFIX))) {
    return undefined;
  }
  const group = parseSeatGroup(slice.slice(SLICE_PREFIX.length, -SLICE_SUFFIX.length));
  if (!group.ok) {
    return undefined;
  }
  return group.value;
}
