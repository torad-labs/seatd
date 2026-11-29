import { describe, expect, test } from "bun:test";
import {
  newSeatNameRefusal,
  newSeatNameRefusalReason,
  parseSeatName,
  type SeatName,
  seatNameByteLength,
} from "./seat-name.ts";

// The canonical label rules, from legacy server/auth/Auth.kt:61-76 (SeatLabelContract).
const rows: readonly { readonly name: string; readonly raw: string; readonly expected: unknown }[] = [
  { name: "a plain name is accepted", raw: "eli-7", expected: { ok: true, value: "eli-7" } },
  { name: "non-ASCII letters are accepted", raw: "sêat_ü", expected: { ok: true, value: "sêat_ü" } },
  { name: "spaces are accepted", raw: "two words", expected: { ok: true, value: "two words" } },
  { name: "an empty name is refused", raw: "", expected: { ok: false, error: { kind: "empty" } } },
  {
    name: "a colon is refused, since it separates an attach principal",
    raw: "a:b",
    expected: { ok: false, error: { kind: "forbiddenCharacter", index: 1 } },
  },
  {
    name: "a C0 control is refused",
    raw: "ab\n",
    expected: { ok: false, error: { kind: "forbiddenCharacter", index: 2 } },
  },
  {
    name: "DEL is refused",
    raw: "\u007f",
    expected: { ok: false, error: { kind: "forbiddenCharacter", index: 0 } },
  },
  {
    name: "a C1 control is refused",
    raw: "x\u0085",
    expected: { ok: false, error: { kind: "forbiddenCharacter", index: 1 } },
  },
  { name: "the first character past C1 is accepted", raw: " ", expected: { ok: true, value: " " } },
  // Addressing a seat is never refused for a lone surrogate: only a new seat's name is (below).
  {
    name: "a lone surrogate is accepted, so a verb naming such a seat finds it or finds none",
    raw: "a\ud800",
    expected: { ok: true, value: "a\ud800" },
  },
];

const ELI_7_BYTES = 5;
const TWO_BYTE_LETTER_COUNT = 32;
const TWO_BYTE_LETTERS_BYTES = 64;
const ASTRAL_LETTER_BYTES = 4;
const LONE_SURROGATE_NAME_BYTES = 4;

/** The name as the parser brands it, failing the test when it is not a seat name at all. */
function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`not a seat name: ${raw}`);
  }
  return parsed.value;
}

/** A name's byte limit is 64, and 32 two-byte letters take exactly that in 32 UTF-16 units. */
const AT_BOUND = "é".repeat(TWO_BYTE_LETTER_COUNT);

const newNameRows: readonly { readonly name: string; readonly raw: string; readonly expected: unknown }[] = [
  { name: "a name of exactly 64 bytes may be a new seat's", raw: AT_BOUND, expected: undefined },
  {
    name: "a name of 65 bytes is too long, counted in bytes",
    raw: `${AT_BOUND}a`,
    expected: { kind: "tooLong", bytes: 65 },
  },
  {
    name: "a lone high surrogate is refused at its UTF-16 index",
    raw: "ab\ud800c",
    expected: { kind: "loneSurrogate", index: 2 },
  },
  {
    name: "a lone low surrogate is refused at its UTF-16 index",
    raw: "\udc00b",
    expected: { kind: "loneSurrogate", index: 0 },
  },
  {
    name: "a high surrogate cut off at the end is lone",
    raw: "ab\ud83d",
    expected: { kind: "loneSurrogate", index: 2 },
  },
  {
    name: "the first lone surrogate is the one placed, after a pair",
    raw: "🪑\udc00\ud800",
    expected: { kind: "loneSurrogate", index: 2 },
  },
  {
    name: "a surrogate pair is one letter past the BMP and may be a new seat's",
    raw: "seat-🪑",
    expected: undefined,
  },
  {
    name: "a name both too long and holding a lone surrogate is refused for its length",
    raw: `${AT_BOUND}\ud800`,
    expected: { kind: "tooLong", bytes: 67 },
  },
  {
    name: "a name holding a path separator or dot segment is refused so inbox sockets stay inside the root",
    raw: "../outside",
    expected: { kind: "pathTraversal" },
  },
  {
    name: "a slash inside a seat name is refused",
    raw: "group/seat",
    expected: { kind: "pathTraversal" },
  },
  {
    name: "a reserved seat_<n> id cannot be chosen as a new seat's name",
    raw: "seat_42",
    expected: { kind: "reservedSeatId" },
  },
];

/** The longest name a root on a Mac under /Users/tester leaves its inbox socket room for. */
const ROOT_LONGEST_NAME_BYTES = 59;
/** One byte past the 64 every new seat is bounded by. */
const NAME_PAST_64 = 65;

describe("seat name", () => {
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect<unknown>(parseSeatName(row.raw)).toEqual(row.expected);
    });
  }
});

// A new seat's name is bounded in the bytes its environment and its readers' files carry, not in UTF-16 units.
describe("a seat name's length", () => {
  test("is its UTF-8 bytes: one per ASCII letter, two for é, four for a letter past the BMP", () => {
    expect([
      seatNameByteLength("eli-7"),
      seatNameByteLength("é".repeat(TWO_BYTE_LETTER_COUNT)),
      seatNameByteLength("🪑"),
    ]).toEqual([ELI_7_BYTES, TWO_BYTE_LETTERS_BYTES, ASTRAL_LETTER_BYTES]);
  });
  test("counts a lone surrogate as the three bytes of U+FFFD, which UTF-8 carries in its place", () => {
    expect(seatNameByteLength("a\ud800")).toBe(LONE_SURROGATE_NAME_BYTES);
  });
});

describe("a new seat's name", () => {
  for (const row of newNameRows) {
    test(`${row.name}`, () => {
      expect<unknown>(newSeatNameRefusal(seatNamed(row.raw))).toEqual(row.expected);
    });
  }
  test("past the longest name its root's inbox socket allows, a name within 64 bytes is refused, and one at it is not", () => {
    const longest = ROOT_LONGEST_NAME_BYTES;
    expect(newSeatNameRefusal(seatNamed("x".repeat(longest)), longest)).toBeUndefined();
    expect(newSeatNameRefusal(seatNamed("x".repeat(longest + 1)), longest)).toEqual({
      kind: "pastInboxSocket",
      bytes: longest + 1,
      longest,
    });
    // A root that leaves room for more than 64 bytes changes nothing: 64 still bounds every new seat.
    expect(newSeatNameRefusal(seatNamed("x".repeat(NAME_PAST_64)), NAME_PAST_64 + 1)).toEqual({
      kind: "tooLong",
      bytes: NAME_PAST_64,
    });
  });

  test("an inbox refusal's reason says why and names the longest name that fits under this root", () => {
    expect(newSeatNameRefusalReason({ kind: "pastInboxSocket", bytes: 61, longest: 59 })).toBe(
      "seat name is 61 bytes, and its inbox socket would pass this host's socket path limit under this root: the longest name that fits is 59 bytes",
    );
  });

  test("the refusal's reason places a lone surrogate and counts a long name, never echoing either", () => {
    const reasons = [
      newSeatNameRefusalReason({ kind: "loneSurrogate", index: 2 }),
      newSeatNameRefusalReason({ kind: "tooLong", bytes: 65 }),
    ];
    expect(reasons).toEqual([
      "seat name holds a lone UTF-16 surrogate at index 2, which a seat's environment cannot carry",
      "seat name is 65 bytes, longer than the 64 a seat may have",
    ]);
  });
});
