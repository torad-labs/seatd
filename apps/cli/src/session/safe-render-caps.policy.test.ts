import { describe, expect, test } from "bun:test";
import {
  BEL,
  CSI,
  CSI_REPEATS_PAST_THE_CAP,
  ESC,
  OSC,
  renderInPieces,
  reportingParser,
  SMALL_CAP,
  ST,
} from "./_safe-render-fixtures.ts";
import { SafeRenderParser } from "./safe-render.policy.ts";

/** What the `--safe` sanitizer does with a control string or a CSI that grows past its cap. */

/** How many times a unit repeats to carry a payload far past `SMALL_CAP`. */
const REPEATS_PAST_THE_CAP = 8;

describe("an oversized control string", () => {
  test("discard survives nested openers and chunk breaks until termination or a reset", () => {
    const payload = "c2VjcmV0".repeat(REPEATS_PAST_THE_CAP);
    const parser = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
    const osc = `${OSC}0;${payload}${OSC}52;c;${payload}${BEL}`;
    const sixel = `${ESC}Pq${"#0;2;0;0;0".repeat(REPEATS_PAST_THE_CAP)}${ST}`;
    const apc = `\u009f${payload}\u009c`;
    const acrossCap = `${OSC}123456${ST}`;
    const stream = `before${osc}middle${sixel}next${apc}end${acrossCap}after`;
    expect(parser.render(stream)).toBe("beforemiddlenextendafter");
    expect(renderInPieces(parser, [...stream])).toBe("beforemiddlenextendafter");

    expect(parser.render(`${OSC}52;c;c2VjcmV0c2VjcmV0`)).toBe("");
    expect(parser.render("still inside")).toBe("");
    parser.reset();
    const title = `${OSC}0;x${BEL}`;
    expect(parser.render(`${title}after`)).toBe(`${title}after`);
  });
});

describe("an oversized CSI", () => {
  test("is dropped to its final byte, so its digits and final byte do not print", () => {
    const { parser, reports } = reportingParser({ maxControlLength: SMALL_CAP, maxCsiLength: SMALL_CAP });
    expect(parser.render(`${OSC}52;c;c2VjcmV0c2VjcmV0`)).toBe("");
    expect(reports.map((report) => report.family)).toEqual(["OSC"]);
    const long = `${CSI}${"1;".repeat(CSI_REPEATS_PAST_THE_CAP)}m`;
    expect(parser.render(`${BEL}before${long}after`)).toBe("beforeafter");
    expect(reports.map((report) => report.family)).toEqual(["OSC", "CSI"]);
    expect(renderInPieces(parser, [`${CSI}1;1;1;`, "1;1;1;1;1;", "1;1m", "after"])).toBe("after");
    expect(parser.render(`${CSI}0mdone`)).toBe(`${CSI}0mdone`);
  });

  test("cut short by an escape lets that escape be judged", () => {
    const parser = new SafeRenderParser({ isSafe: true, maxCsiLength: SMALL_CAP });
    const digits = "1".repeat(CSI_REPEATS_PAST_THE_CAP);
    expect(parser.render(`${CSI}${digits}${ESC}[0mafter`)).toBe(`${CSI}0mafter`);
    expect(parser.render(`${CSI}${digits}${ESC}]52;c;c2VjcmV0${BEL}after`)).toBe("after");
  });
});

function reentrantRender(input: string): { readonly outer: string; readonly nested: string[] } {
  const nested: string[] = [];
  const parser: SafeRenderParser = new SafeRenderParser({
    isSafe: true,
    maxCsiLength: 6,
    onBlocked: (): void => {
      nested.push(parser.render("Z"));
    },
  });
  return { outer: parser.render(input), nested };
}

describe("a report that renders again", () => {
  // Pinned to 3ffe1a5b: the dropped CSI is still the parser's state while it is reported, so a nested render
  // finishes it with its own final byte.
  test("sees a finished, a skipped or an oversized CSI as it stood when it was dropped", () => {
    expect(reentrantRender(`${CSI}6n`)).toEqual({ outer: "", nested: [`${CSI}6Z`] });
    expect(reentrantRender(`${CSI}1 q`)).toEqual({ outer: "", nested: [`${CSI}1Z`] });
    expect(reentrantRender(`${CSI}1234567m`)).toEqual({ outer: "", nested: [`${CSI}12345Z`] });
  });
});
