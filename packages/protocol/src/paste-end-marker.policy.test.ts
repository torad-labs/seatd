import { expect, test } from "bun:test";
import { hasPasteEndMarker } from "./paste-end-marker.policy.ts";

const ESC = "\u001b";
const C1_CSI = "\u009b";
const DEL = "\u007f";
const NUL = "\u0000";
const CAN = "\u0018";
/** As many 8-bit CSIs as fit one frame, and far longer than one pass over them takes. */
const FRAMEFUL = 130_000;
const ONE_PASS_MS = 1000;

/** Every form a VT parser dispatches as `CSI 201 ~`, which would end a bracketed paste early. */
const MARKED: readonly (readonly [string, string])[] = [
  ["7-bit CSI", `before${ESC}[201~after`],
  ["8-bit CSI", `before${C1_CSI}201~after`],
  ["7-bit CSI with a leading zero", `before${ESC}[0201~after`],
  ["8-bit CSI with leading zeros", `before${C1_CSI}00201~after`],
  ["DEL inside the sequence", `embedded del ${ESC}[${DEL}201~`],
  ["NUL between the digits", `embedded nul ${ESC}[2${NUL}01~`],
  ["characters past ASCII inside the sequence", `embedded non-ascii ${ESC}\u200b[201\u00a0~`],
  ["trailing parameters", `subparams ${ESC}[201;1~`],
  ["colon subparameters", `colon subparams ${ESC}[201:0~`],
  ["DEL and trailing parameters together", `early${ESC}[${DEL}201;1~rest`],
  ["an 8-bit CSI between the digits", `${C1_CSI}2${C1_CSI}01~`],
  ["an 8-bit CSI after digits of another sequence", `${C1_CSI}5${C1_CSI}201~`],
  ["an 8-bit CSI inside the escape", `${ESC}${C1_CSI}[201~`],
];

/** Text a VT parser never dispatches as `CSI 201 ~`. */
const UNMARKED: readonly (readonly [string, string])[] = [
  ["a sequence CAN cancels", `cancelled ${ESC}[${CAN}201~`],
  ["only the paste's start", `${ESC}[200~ only the start`],
  ["a longer parameter", `${ESC}[2010~`],
  ["a marker's digits in a later parameter", `${ESC}[1;201~`],
  ["digits no one sequence holds", `${C1_CSI}2${C1_CSI}1~`],
  ["plain text", "plain text"],
];

test("only complete paste terminators in the byte stream block delivery", () => {
  for (const [cases, present] of [
    [MARKED, true],
    [UNMARKED, false],
  ] as const) {
    for (const [name, text] of cases) {
      expect(hasPasteEndMarker(text), name).toBe(present);
    }
  }
});

test("a frame full of sequence starts is read in one pass", () => {
  const starts = C1_CSI.repeat(FRAMEFUL);
  const since = performance.now();
  expect(hasPasteEndMarker(starts)).toBe(false);
  expect(hasPasteEndMarker(`${starts}201~`)).toBe(true);
  expect(performance.now() - since).toBeLessThan(ONE_PASS_MS);
});
