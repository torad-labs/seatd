import { describe, expect, test } from "bun:test";
import { jsonStringBytes, keepTail, splitByJsonBytes } from "./json-string-bytes.ts";

const encoder = new TextEncoder();

/** What a kept tail and its marker may cost together. */
const TAIL_BUDGET_BYTES = 40;
const MARKER = "[cut] ";
/** Older text in front of the newest line, enough to be far past the budget. */
const OLD_REPEATS = 20;
/** Quotes cost two bytes each, so 30 of them are 60 bytes: past the budget with fewer units than it. */
const QUOTE_COUNT = 30;
/** The quotes the marker leaves room for: six marker bytes and 17 escaped quotes make the budget. */
const KEPT_QUOTE_COUNT = 17;
/** An emoji is a surrogate pair that costs four bytes. */
const EMOJI_COUNT = 30;
/** The emoji the marker leaves room for: six marker bytes and eight emoji make 38 of the 40 bytes. */
const KEPT_EMOJI_COUNT = 8;
const KEPT_EMOJI_WIRE_BYTES = 38;
/** Each sample is repeated so it runs far past one piece. */
const SAMPLE_REPEATS = 9;
const PIECE_BYTES = 13;
/** Five emoji, cut into pieces of nine bytes: two emoji fill a piece, a third would make it twelve. */
const SPLIT_EMOJI_COUNT = 5;
const SPLIT_EMOJI_PIECE_BYTES = 9;
/** Two escaped quotes fill a piece of four bytes. */
const SPLIT_QUOTE_PIECE_BYTES = 4;

/** What a frame carries for `text`: its JSON string's UTF-8 bytes, the two quotes left out. */
function wireBytes(text: string): number {
  return encoder.encode(JSON.stringify(text)).byteLength - 2;
}

const SAMPLES: readonly string[] = [
  "",
  "plain ascii text",
  'a "quoted" path\\with\\backslashes',
  "tabs\tnew\nlines\rand\bthe\fothers",
  "control \u0001\u0002\u001f and delete \u007f",
  "accents é ñ ü and a 2-byte ß",
  "three bytes: 中文 and the separators   ",
  "astral: 😀🚀 and a flag 🇧🇷",
  "a lone high \ud800 and a lone low \udc00 surrogate",
  "a low then high \udc00\ud800 is two lone halves",
];

describe("the wire size of a string", () => {
  test("is what JSON writes for it, escapes and surrogates included", () => {
    for (const sample of SAMPLES) {
      expect(jsonStringBytes(sample)).toBe(wireBytes(sample));
    }
  });
});

describe("keeping a tail", () => {
  const limits = { maxBytes: TAIL_BUDGET_BYTES, marker: MARKER };

  test("leaves a text that fits exactly as it is", () => {
    const fits = "x".repeat(TAIL_BUDGET_BYTES);
    expect(keepTail(fits, limits)).toBe(fits);
    expect(keepTail("short", limits)).toBe("short");
  });

  test("keeps the newest end, led by the marker, within the bound", () => {
    const text = `${"old ".repeat(OLD_REPEATS)}newest line`;
    const kept = keepTail(text, limits);
    expect(kept.startsWith(MARKER)).toBe(true);
    expect(kept.endsWith("newest line")).toBe(true);
    expect(text.endsWith(kept.slice(MARKER.length))).toBe(true);
    expect(jsonStringBytes(kept)).toBeLessThanOrEqual(TAIL_BUDGET_BYTES);
    // The tail is the longest that fits: one more unit would not.
    const tail = kept.slice(MARKER.length);
    const longer = text.slice(text.length - tail.length - 1);
    expect(jsonStringBytes(`${MARKER}${longer}`)).toBeGreaterThan(TAIL_BUDGET_BYTES);
  });

  test("measures escapes as the wire does, so quotes count twice", () => {
    const quotes = '"'.repeat(QUOTE_COUNT);
    expect(quotes.length).toBeLessThan(TAIL_BUDGET_BYTES);
    const kept = keepTail(quotes, limits);
    expect(kept).toBe(`${MARKER}${'"'.repeat(KEPT_QUOTE_COUNT)}`);
    expect(wireBytes(kept)).toBe(TAIL_BUDGET_BYTES);
  });

  test("never splits a surrogate pair", () => {
    const kept = keepTail("😀".repeat(EMOJI_COUNT), limits);
    const tail = kept.slice(MARKER.length);
    expect(tail).toBe("😀".repeat(KEPT_EMOJI_COUNT));
    expect(wireBytes(kept)).toBe(KEPT_EMOJI_WIRE_BYTES);
  });
});

describe("splitting by wire size", () => {
  test("leaves a text that fits as one piece", () => {
    expect(splitByJsonBytes("short", TAIL_BUDGET_BYTES)).toEqual(["short"]);
    expect(splitByJsonBytes("", TAIL_BUDGET_BYTES)).toEqual([""]);
  });

  test("cuts every sample into pieces within the bound that join back whole", () => {
    for (const sample of SAMPLES) {
      const text = sample.repeat(SAMPLE_REPEATS);
      const pieces = splitByJsonBytes(text, PIECE_BYTES);
      expect(pieces.join("")).toBe(text);
      for (const piece of pieces) {
        expect(wireBytes(piece)).toBeLessThanOrEqual(PIECE_BYTES);
      }
    }
  });

  test("never splits a surrogate pair, and fills each piece before cutting", () => {
    const pieces = splitByJsonBytes("😀".repeat(SPLIT_EMOJI_COUNT), SPLIT_EMOJI_PIECE_BYTES);
    expect(pieces).toEqual(["😀😀", "😀😀", "😀"]);
  });

  test("measures escapes as the wire does", () => {
    expect(splitByJsonBytes('""""', SPLIT_QUOTE_PIECE_BYTES)).toEqual(['""', '""']);
  });
});
