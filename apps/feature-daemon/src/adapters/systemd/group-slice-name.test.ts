import { describe, expect, test } from "bun:test";
import { groupLineage, parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { groupOfSlice, sliceOfGroup } from "./group-slice-name.ts";

/*
 * A group's user slice: systemd nests `x-y.slice` inside `x.slice`, so a group's slice sits inside the slice of every
 * group its name nests in, and every group sits inside `app.slice`, where a seat with no group runs.
 */

const SLICE_SUFFIX = ".slice";
const GROUPS: readonly string[] = ["a", "a-b", "space-programs", "x_1-y_2-z", "deep-er-than-three-levels"];

function groupNamed(raw: string): SeatGroup {
  const group = parseSeatGroup(raw);
  if (!group.ok) {
    throw new Error(`test group ${raw} was refused: ${group.error}`);
  }
  return group.value;
}

describe("a group's slice", () => {
  test("is app-seatd-<group>.slice, inside the slice of every group its name nests in", () => {
    for (const raw of GROUPS) {
      const group = groupNamed(raw);
      expect(sliceOfGroup(group)).toBe(`app-seatd-${group}.slice`);
      const stems = groupLineage(group).map((outer) => sliceOfGroup(outer).slice(0, -SLICE_SUFFIX.length));
      for (const [index, inner] of stems.slice(1).entries()) {
        expect(inner.startsWith(`${stems[index]}-`)).toBe(true);
      }
    }
  });

  test("reads back as its group, and a slice no group makes reads as none", () => {
    for (const raw of GROUPS) {
      const group = groupNamed(raw);
      expect(groupOfSlice(sliceOfGroup(group))).toBe(group);
    }
    for (const slice of [
      "app.slice",
      "app-seatd.slice",
      "app-seatd-.slice",
      "app-seatd-a--b.slice",
      "app-seatd-a.scope",
      "seatd-a.slice",
      "a.slice",
    ]) {
      expect(groupOfSlice(slice)).toBeUndefined();
    }
  });
});
