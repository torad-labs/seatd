import { describe, expect, test } from "bun:test";
import {
  BEL,
  C1_CSI,
  C1_OSC,
  CAN,
  CSI,
  CSI_REPEATS_PAST_THE_CAP,
  ESC,
  OSC,
  reportingParser,
  SMALL_CAP,
  SUB,
} from "./_safe-render-fixtures.ts";
import { type SafeRenderOptions, SafeRenderParser } from "./safe-render.policy.ts";

/** What CAN and SUB do to a sequence the `--safe` sanitizer holds open. */

/** A graphics payload longer than the sanitizer's default control-string cap of 4096. */
const PAST_THE_DEFAULT_CONTROL_CAP = 5000;

/** A sequence the sanitizer holds open, and the caps that put it in the state its name gives. */
interface OpenSequence {
  readonly name: string;
  readonly opening: string;
  readonly limits?: Pick<SafeRenderOptions, "maxCsiLength" | "maxControlLength">;
}

/** Every state the sanitizer is in while a sequence is open, before and after a cap, text of its own already in. */
const OPEN_SEQUENCES: readonly OpenSequence[] = [
  { name: "an ESC", opening: ESC },
  { name: "an ESC with intermediates", opening: `${ESC}(` },
  { name: "a CSI", opening: `${CSI}1;3` },
  { name: "a C1 CSI", opening: `${C1_CSI}1;3` },
  {
    name: "a CSI past its cap",
    opening: `${CSI}${"1".repeat(CSI_REPEATS_PAST_THE_CAP)}`,
    limits: { maxCsiLength: SMALL_CAP },
  },
  { name: "an OSC title", opening: `${OSC}0;title` },
  { name: "an OSC clipboard write", opening: `${OSC}52;c;c2VjcmV0` },
  { name: "a C1 OSC clipboard write", opening: `${C1_OSC}52;c;c2VjcmV0` },
  { name: "a DCS", opening: `${ESC}Pq#0;2;0;0;0` },
  { name: "an APC", opening: `${ESC}_Gpayload` },
  { name: "a PM", opening: `${ESC}^payload` },
  { name: "a SOS", opening: `${ESC}Xpayload` },
  { name: "an escape inside a control string", opening: `${OSC}52;c;c2Vj${ESC}` },
  { name: "an APC past its cap", opening: `${ESC}_G${"x".repeat(PAST_THE_DEFAULT_CONTROL_CAP)}` },
  {
    name: "an OSC past a small cap",
    opening: `${OSC}52;c;${"c2VjcmV0".repeat(2)}`,
    limits: { maxControlLength: SMALL_CAP },
  },
  {
    name: "a DCS past a small cap",
    opening: `${ESC}Pq${"#0;2;0;0;0".repeat(2)}`,
    limits: { maxControlLength: SMALL_CAP },
  },
  {
    name: "an escape inside a control string past its cap",
    opening: `${OSC}52;c;${"c2VjcmV0".repeat(2)}${ESC}`,
    limits: { maxControlLength: SMALL_CAP },
  },
];

describe("CAN and SUB cancel the sequence that is open", () => {
  for (const open of OPEN_SEQUENCES) {
    for (const [cancelName, cancel] of [
      ["CAN", CAN],
      ["SUB", SUB],
    ] as const) {
      test(`${cancelName} cancels ${open.name}, and the text after it prints, in one chunk or in three`, () => {
        const whole = new SafeRenderParser({ isSafe: true, ...open.limits });
        expect(whole.render(`${open.opening}${cancel}prompt> `)).toBe("prompt> ");

        const chunked = new SafeRenderParser({ isSafe: true, ...open.limits });
        const middle = Math.floor(open.opening.length / 2);
        expect(chunked.render(open.opening.slice(0, middle))).toBe("");
        expect(chunked.render(open.opening.slice(middle))).toBe("");
        expect(chunked.render(cancel)).toBe("");
        expect(chunked.render("prompt> ")).toBe("prompt> ");
      });
    }
  }
});

describe("after a CAN or SUB", () => {
  test("a large graphics string cancelled before its terminator does not hide the prompt after it", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    expect(parser.render(`${ESC}_G${"x".repeat(PAST_THE_DEFAULT_CONTROL_CAP)}${CAN}prompt> `)).toBe(
      "prompt> ",
    );
    expect(parser.render("and the next line\n")).toBe("and the next line\n");
  });

  test("the parser reads fresh: what only draws passes and a hostile sequence is still dropped", () => {
    for (const cancel of [CAN, SUB]) {
      const parser = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
      const cancelled = `${OSC}52;c;${"c2VjcmV0".repeat(2)}${cancel}`;
      expect(parser.render(`${cancelled}${CSI}1;31mred${CSI}0m`)).toBe(`${CSI}1;31mred${CSI}0m`);
      expect(parser.render(`${cancelled}${OSC}52;c;c2VjcmV0${BEL}after`)).toBe("after");
      expect(parser.render(`${OSC}0;title${cancel}${OSC}0;kept${BEL}after`)).toBe(`${OSC}0;kept${BEL}after`);
    }
  });

  test("a string that finished before it prints whole, as the cancel did not end it", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    expect(parser.render(`${OSC}0;title${BEL}${CAN}after`)).toBe(`${OSC}0;title${BEL}after`);
  });

  test("outside a sequence CAN and SUB print nothing", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    expect(parser.render(`a${CAN}b${SUB}c`)).toBe("abc");
  });
});

describe("the report of a cancelled control string", () => {
  test("comes once, with its whole length and never its payload", () => {
    const { parser, reports } = reportingParser();
    const cancelled = `${OSC}52;c;c2VjcmV0${CAN}`;
    expect(parser.render(`before${cancelled}after`)).toBe("beforeafter");
    expect(reports).toEqual([{ family: "OSC", length: cancelled.length }]);
  });

  test("came at the cap when one cancelled after it, and is not made again", () => {
    const { parser, reports } = reportingParser({ maxControlLength: SMALL_CAP });
    const families = (): string[] => reports.map((report) => report.family);
    expect(parser.render(`${OSC}52;c;${"c2VjcmV0".repeat(2)}`)).toBe("");
    expect(families()).toEqual(["OSC"]);
    expect(parser.render(`${SUB}after`)).toBe("after");
    expect(families()).toEqual(["OSC"]);
  });
});
