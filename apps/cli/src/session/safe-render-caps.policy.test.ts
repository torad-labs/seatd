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
  test("is dropped to its terminator, so none of its tail prints", () => {
    const payload = "c2VjcmV0".repeat(REPEATS_PAST_THE_CAP);
    const osc = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
    expect(osc.render(`before${OSC}52;c;${payload}${BEL}after`)).toBe("beforeafter");

    const sixel = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
    expect(sixel.render(`before${ESC}Pq${"#0;2;0;0;0".repeat(REPEATS_PAST_THE_CAP)}${ST}after`)).toBe(
      "beforeafter",
    );

    const apc = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
    expect(apc.render(`before\u009f${payload}\u009cafter`)).toBe("beforeafter");
  });

  test("stays dropped across chunks until its terminator arrives", () => {
    const parser = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
    expect(renderInPieces(parser, [`${OSC}52;c;`, "c2VjcmV0", "c2VjcmV0", "c2VjcmV0"])).toBe("");
    expect(parser.render(`${BEL}after`)).toBe("after");
  });

  test("still ends at a terminator split across the cap", () => {
    const parser = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
    // The escape is the unit that passes the cap, and the backslash that completes the ST follows it.
    expect(parser.render(`${OSC}123456${ESC}`)).toBe("");
    expect(parser.render("\\after")).toBe("after");
  });

  test("is dropped whole when it holds another sequence's opener", () => {
    const parser = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
    expect(parser.render(`${OSC}0;title-longer-than-the-cap${ESC}]52;c;c2VjcmV0${BEL}after`)).toBe("after");
  });

  test("stops being dropped at a reset when it never terminates", () => {
    const parser = new SafeRenderParser({ isSafe: true, maxControlLength: SMALL_CAP });
    expect(parser.render(`${OSC}52;c;c2VjcmV0c2VjcmV0`)).toBe("");
    expect(parser.render("still inside")).toBe("");
    parser.reset();
    expect(parser.render("after")).toBe("after");
  });
});

describe("an oversized CSI", () => {
  test("is dropped to its final byte, so its digits and final byte do not print", () => {
    const parser = new SafeRenderParser({ isSafe: true, maxCsiLength: SMALL_CAP });
    const long = `${CSI}${"1;".repeat(CSI_REPEATS_PAST_THE_CAP)}m`;
    expect(parser.render(`before${long}after`)).toBe("beforeafter");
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

describe("the report of an oversized sequence", () => {
  test("comes once, when it passes its cap, and not again at its end", () => {
    const { parser, reports } = reportingParser({ maxControlLength: SMALL_CAP, maxCsiLength: SMALL_CAP });
    parser.render(`${OSC}52;c;c2VjcmV0c2VjcmV0${BEL}${CSI}${"1".repeat(CSI_REPEATS_PAST_THE_CAP)}m`);
    expect(reports.map((report) => report.family)).toEqual(["OSC", "CSI"]);
  });
});

/** What a report that renders again sees: the outer render's output, and what each nested render returned. */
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
