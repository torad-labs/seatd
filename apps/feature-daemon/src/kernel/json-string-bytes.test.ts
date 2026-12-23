import { expect, test } from "bun:test";
import { jsonStringBytes, keepTail, splitByJsonBytes } from "./json-string-bytes.ts";

const encoder = new TextEncoder();

/** What a kept tail and its marker may cost together. */
const TAIL_BUDGET_BYTES = 40;
const MARKER = "[cut] ";
const SAMPLE_REPEATS = 9;
const PIECE_BYTES = 13;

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

test("keeping a tail returns the longest whole-code-point suffix that fits alongside the marker", () => {
  const fits = "x".repeat(TAIL_BUDGET_BYTES);
  const samples = [
    ...SAMPLES,
    fits,
    `${fits}newest line`,
    '"'.repeat(TAIL_BUDGET_BYTES),
    "🪑".repeat(TAIL_BUDGET_BYTES),
  ];
  for (const text of samples) {
    expect(jsonStringBytes(text)).toBe(wireBytes(text));
    const points = Array.from(text);
    // A wire-format oracle, independent of the implementation's UTF-16 accounting.
    const candidates = [text, ...points.map((_, i) => MARKER + points.slice(i + 1).join(""))];
    const costs = candidates.map(wireBytes);
    for (let maxBytes = wireBytes(MARKER); maxBytes <= TAIL_BUDGET_BYTES; maxBytes += 1) {
      const expected = candidates[costs.findIndex((cost) => cost <= maxBytes)];
      if (expected === undefined) {
        throw new Error("the marker alone must fit the test budget");
      }
      const kept = keepTail(text, { maxBytes, marker: MARKER });
      expect({ text, maxBytes, kept }).toEqual({ text, maxBytes, kept: expected });
    }
  }
});

test("at every budget a split is greedy and keeps whole code points, even when one escape alone exceeds it", () => {
  const escaped = ['""', "\u0001", "🪑"].join("");
  const samples = [...SAMPLES, "short", escaped];
  for (const sample of samples) {
    const text = sample.repeat(SAMPLE_REPEATS);
    for (let limit = 1; limit <= PIECE_BYTES; limit += 1) {
      const expected: string[] = [];
      let piece = "";
      for (const point of text) {
        if (piece !== "" && wireBytes(piece + point) > limit) {
          expected.push(piece);
          piece = "";
        }
        piece += point;
      }
      expected.push(piece);
      expect(splitByJsonBytes(text, limit), String(limit)).toEqual(expected);
    }
    expect(splitByJsonBytes(sample, Math.max(1, wireBytes(sample)))).toEqual([sample]);
  }
});
