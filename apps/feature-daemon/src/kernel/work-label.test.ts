import { describe, expect, test } from "bun:test";
import { parseWorkLabel } from "./work-label.ts";

/*
 * A work label is what a caller names the work a seat is part of: 1 to 64 of a-z, 0-9, `.`, `_`, `/` and `-`, led by
 * a letter or a digit. Whatever is accepted reads back as written, and whatever is refused says why without being
 * changed into something else.
 */

const LONGEST = 64;
const LONGEST_LABEL = `a${"b1._/-".repeat(LONGEST)}`.slice(0, LONGEST);

const ACCEPTED: readonly (readonly [why: string, label: string])[] = [
  ["a branch name", "feature/staged-checks"],
  ["a release", "rel-2"],
  ["dots and underscores after the first", "spawned.x_1"],
  ["a leading digit", "9lives"],
  ["one character", "a"],
  ["64 characters", LONGEST_LABEL],
];

const REFUSED: readonly (readonly [why: string, label: string])[] = [
  ["nothing", ""],
  ["65 characters", `${LONGEST_LABEL}z`],
  ["upper case", "Feature/x"],
  ["a space", "two words"],
  ["a colon", "feat:x"],
  ["a leading dot", ".hidden"],
  ["a leading slash", "/abs"],
  ["a leading dash", "-dash"],
  ["a leading underscore", "_under"],
  ["a letter outside ASCII", "café"],
  ["a control character", "work\n"],
];

describe("work labels", () => {
  for (const [why, label] of ACCEPTED) {
    test(`${why} is a label, as written`, () => {
      expect(parseWorkLabel(label)).toMatchObject({ ok: true, value: label });
    });
  }

  for (const [why, label] of REFUSED) {
    test(`${why} is refused, naming what was sent`, () => {
      expect(parseWorkLabel(label)).toEqual({
        ok: false,
        error: expect.stringContaining(JSON.stringify(label)),
      });
    });
  }
});
