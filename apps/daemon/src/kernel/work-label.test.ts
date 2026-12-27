import { expect, test } from "bun:test";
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

test("work labels accept their exact alphabet up to 64 characters, with no leading separators", () => {
  const over = `${LONGEST_LABEL}z`;
  for (let length = 0; length <= over.length; length += 1) {
    const label = over.slice(0, length);
    expect<unknown>(parseWorkLabel(label)).toEqual(labelResult(label, length > 0 && length <= LONGEST));
  }
  for (let code = 0; code < LATIN_1_SIZE; code += 1) {
    const character = String.fromCodePoint(code);
    const last = LONGEST_LABEL.slice(0, -1) + character;
    const allowed = LETTER_OR_DIGIT.test(character);
    expect<unknown>(parseWorkLabel(character)).toEqual(labelResult(character, allowed));
    expect<unknown>(parseWorkLabel(last)).toEqual(labelResult(last, allowed || "._/-".includes(character)));
  }
});
