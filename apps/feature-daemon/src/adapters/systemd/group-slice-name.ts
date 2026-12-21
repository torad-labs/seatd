import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";

/*
 * The user slice a group's seats run in, `app-seatd-<group>.slice` (28-seat-groups.md). systemd nests a slice by the
 * dashes in its name, which is how group `a-b` runs inside group `a`, and `a`'s caps hold both.
 */

/**
 * Every seat runs under `app-seatd.slice`: ungrouped seats directly inside it, and grouped seats in
 * `app-seatd-<group>.slice`, which systemd nests inside `app-seatd.slice` by its dashes. That caps only slices
 * seatd owns while letting one ceiling on `app-seatd.slice` bound the whole fleet.
 */
const SEATD_SLICE = "app-seatd.slice";
const SLICE_PREFIX = "app-seatd-";
const SLICE_SUFFIX = ".slice";

/** The user slice a group's seats run in. */
function sliceOfGroup(group: SeatGroup): string {
  return `${SLICE_PREFIX}${group}${SLICE_SUFFIX}`;
}

/** The group whose slice this is, or undefined for a slice no group makes. */
function groupOfSlice(slice: string): SeatGroup | undefined {
  if (!(slice.startsWith(SLICE_PREFIX) && slice.endsWith(SLICE_SUFFIX))) {
    return undefined;
  }
  const group = parseSeatGroup(slice.slice(SLICE_PREFIX.length, -SLICE_SUFFIX.length));
  if (!group.ok) {
    return undefined;
  }
  return group.value;
}

export { groupOfSlice, SEATD_SLICE, sliceOfGroup };
