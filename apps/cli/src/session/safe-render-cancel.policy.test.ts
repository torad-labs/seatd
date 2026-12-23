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

test("cancelling any open sequence is equivalent to starting fresh, even beyond its cap", () => {
  const prompt = `prompt> ${CSI}31mred${CSI}0m`;
  const clipboard = `${OSC}52;c;c2VjcmV0${BEL}`;
  for (const { name, opening, limits } of OPEN_SEQUENCES) {
    const options = { isSafe: true, ...limits };
    const middle = Math.floor(opening.length / 2);
    const parser = new SafeRenderParser(options);
    for (const cancel of [CAN, SUB]) {
      const context = `${name}: ${JSON.stringify(cancel)}`;
      const suffix = `${prompt}${clipboard}after`;
      expect(new SafeRenderParser(options).render(opening + cancel + suffix), context).toBe(`${prompt}after`);
      // Reuse a live parser: neither the torn sequence nor its cancellation may poison the next read.
      expect(parser.render(opening.slice(0, middle)), context).toBe("");
      expect(parser.render(opening.slice(middle)), context).toBe("");
      expect(parser.render(cancel), context).toBe("");
      expect(parser.render(prompt), context).toBe(prompt);
      expect(parser.render(`${clipboard}after`), context).toBe("after");
    }
    parser.render(opening);
    parser.reset();
    expect(parser.render(prompt), name).toBe(prompt);
  }
});

describe("the report of a cancelled control string", () => {
  test("comes once, with its whole length and never its payload", () => {
    const { parser, reports } = reportingParser();
    const cancelled = `${OSC}52;c;c2VjcmV0${CAN}`;
    const title = `${OSC}0;kept${BEL}`;
    const stream = `a${CAN}${title}${SUB}b${cancelled}${title}c`;
    expect(parser.render(stream)).toBe(`a${title}b${title}c`);
    expect(reports).toEqual([{ family: "OSC", length: cancelled.length }]);
    expect(parser.render(`a${title}b${OSC}0;lost${CAN}${title}c`)).toBe(`a${title}b${title}c`);
    expect(reports).toHaveLength(1);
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
