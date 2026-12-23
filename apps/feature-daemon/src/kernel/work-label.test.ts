import { describe, expect, test } from "bun:test";
import { parseWorkLabel } from "./work-label.ts";

/*
 * A work label is what a caller names the work a seat is part of: 1 to 64 of a-z, 0-9, `.`, `_`, `/` and `-`, led by
 * a letter or a digit. Whatever is accepted reads back as written, and whatever is refused says why without being
 * changed into something else.
 */

const LONGEST = 64;
const LONGEST_LABEL = `a${"b1._/-".repeat(LONGEST)}`.slice(0, LONGEST);

const LATIN_1_SIZE = 256;
const LETTER_OR_DIGIT = /^[a-z0-9]$/u;

function labelResult(value: string, isAllowed: boolean): unknown {
  if (isAllowed) {
    return { ok: true, value };
  }
  return { ok: false, error: expect.stringContaining(JSON.stringify(value)) };
}

describe("work labels", () => {
  test("one through 64 characters are carried unchanged; either side names the offending input", () => {
    expect<unknown>(parseWorkLabel("9")).toEqual({ ok: true, value: "9" });
    expect<unknown>(parseWorkLabel(LONGEST_LABEL)).toEqual({ ok: true, value: LONGEST_LABEL });
    expect(parseWorkLabel("")).toEqual({ ok: false, error: expect.stringContaining('""') });
    const over = `${LONGEST_LABEL}z`;
    expect(parseWorkLabel(over)).toEqual({ ok: false, error: expect.stringContaining(JSON.stringify(over)) });
  });

  test("only letters and digits can start a label; separators become legal inside it", () => {
    for (let code = 0; code < LATIN_1_SIZE; code += 1) {
      const character = String.fromCodePoint(code);
      const first = `${character}work`;
      const last = `work${character}`;
      const allowed = LETTER_OR_DIGIT.test(character);
      expect<unknown>(parseWorkLabel(first)).toEqual(labelResult(first, allowed));
      expect<unknown>(parseWorkLabel(last)).toEqual(labelResult(last, allowed || "._/-".includes(character)));
    }
  });
});
