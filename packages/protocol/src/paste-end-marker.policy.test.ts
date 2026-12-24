import { expect, test } from "bun:test";
import { hasPasteEndMarker } from "./paste-end-marker.policy.ts";

const ESC = "\u001b";
const C1_CSI = "\u009b";
const DEL = "\u007f";
const NUL = "\u0000";
const CAN = "\u0018";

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
];

/** Text a VT parser never dispatches as `CSI 201 ~`. */
const UNMARKED: readonly (readonly [string, string])[] = [
  ["a sequence CAN cancels", `cancelled ${ESC}[${CAN}201~`],
  ["only the paste's start", `${ESC}[200~ only the start`],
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
