import { describe, expect, test } from "bun:test";
import { type Draws, drawsFrom } from "./_generated-inputs.ts";
import type { Result } from "./result.ts";
import { groupLineage, parseSeatGroup, SEAT_GROUP_MAX_LENGTH, type SeatGroup } from "./seat-group.ts";

/*
 * A seat group nests by the dashes in its name, so `a-b` sits inside `a`. Whatever name is accepted must be one whose
 * every dash-prefix is a group too.
 */

const LETTER_COUNT = 26;
const DIGIT_COUNT = 10;
/** The characters a segment of a group's name may hold: lower-case letters, digits and `_`. */
const SEGMENT_CHARACTERS: readonly string[] = [
  ...Array.from({ length: LETTER_COUNT }, (_unused, index) =>
    String.fromCodePoint("a".charCodeAt(0) + index),
  ),
  ...Array.from({ length: DIGIT_COUNT }, (_unused, index) => String(index)),
  "_",
];
const RUNS = 500;
const MAX_SEGMENTS = 5;
const MAX_SEGMENT_LENGTH = 8;

function generatedGroupName(draws: Draws): string {
  const segments = Array.from({ length: draws.between(1, MAX_SEGMENTS) }, () =>
    Array.from({ length: draws.between(1, MAX_SEGMENT_LENGTH) }, () => draws.pick(SEGMENT_CHARACTERS)).join(
      "",
    ),
  );
  return segments.join("-");
}

function groupNamed(raw: string): SeatGroup {
  const group = parseSeatGroup(raw);
  if (!group.ok) {
    throw new Error(`generated name ${raw} was refused: ${group.error}`);
  }
  return group.value;
}

describe("seat group names", () => {
  test("every accepted name nests: each dash-prefix is a group that holds it", () => {
    const draws = drawsFrom(1);
    for (let run = 0; run < RUNS; run += 1) {
      const name = generatedGroupName(draws);
      expect<Result<string, string>>(parseSeatGroup(name)).toEqual({ ok: true, value: name });
      const lineage = groupLineage(groupNamed(name));
      expect<string | undefined>(lineage.at(-1)).toBe(name);
      expect(lineage.length).toBe(name.split("-").length);
      for (const ancestor of lineage) {
        expect(parseSeatGroup(ancestor).ok).toBe(true);
        expect(name === ancestor || name.startsWith(`${ancestor}-`)).toBe(true);
      }
    }
  });

  test("a name that is not a group's is refused with the reason", () => {
    for (const name of ["", "Upper", "a--b", "-a", "a-", "a.b", "a b", "a/b", "é", "a\nb", "a\\x2db"]) {
      expect(parseSeatGroup(name)).toEqual({ ok: false, error: expect.stringContaining("group") });
    }
    expect(parseSeatGroup("a".repeat(SEAT_GROUP_MAX_LENGTH)).ok).toBe(true);
    expect(parseSeatGroup("a".repeat(SEAT_GROUP_MAX_LENGTH + 1)).ok).toBe(false);
  });
});
