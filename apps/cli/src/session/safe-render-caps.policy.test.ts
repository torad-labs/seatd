import { describe, expect, test } from "bun:test";
import {
  BEL,
  CSI,
  ESC,
  OSC,
  pastTheControlCap,
  pastTheCsiCap,
  renderInPieces,
  reportingParser,
  ST,
} from "./_safe-render-fixtures.ts";
import { SafeRenderParser } from "./safe-render.policy.ts";
import { MAX_CONTROL_LENGTH, MAX_CSI_LENGTH } from "./terminal-units.policy.ts";

/** What the `--safe` sanitizer does with a control string or a CSI that grows past its cap. */

describe("an oversized control string", () => {
  test("discard survives nested openers and chunk breaks until termination or a reset", () => {
    const payload = pastTheControlCap("c2VjcmV0");
    const parser = new SafeRenderParser({ isSafe: true });
    const osc = `${OSC}0;${payload}${OSC}52;c;${payload}${BEL}`;
    const sixel = `${ESC}Pq${pastTheControlCap("#0;2;0;0;0")}${ST}`;
    const apc = `\u009f${payload}\u009c`;
    // Its last unit within the cap is the one before the terminator, whose two units straddle it.
    const acrossCap = `${OSC}${"1".repeat(MAX_CONTROL_LENGTH - OSC.length)}${ST}`;
    const stream = `before${osc}middle${sixel}next${apc}end${acrossCap}after`;
    expect(parser.render(stream)).toBe("beforemiddlenextendafter");
    expect(renderInPieces(parser, [...stream])).toBe("beforemiddlenextendafter");

    expect(parser.render(`${OSC}52;c;${payload}`)).toBe("");
    expect(parser.render("still inside")).toBe("");
    parser.reset();
    const title = `${OSC}0;x${BEL}`;
    expect(parser.render(`${title}after`)).toBe(`${title}after`);
  });
});

describe("an oversized CSI", () => {
  test("is dropped to its final byte, so its digits and final byte do not print", () => {
    const { parser, reports } = reportingParser();
    expect(parser.render(`${OSC}52;c;${pastTheControlCap("c2VjcmV0")}`)).toBe("");
    expect(reports.map((report) => report.family)).toEqual(["OSC"]);
    const long = `${CSI}${pastTheCsiCap("1;")}m`;
    expect(parser.render(`${BEL}before${long}after`)).toBe("beforeafter");
    expect(reports.map((report) => report.family)).toEqual(["OSC", "CSI"]);
    const upToTheCap = `${CSI}${"1;".repeat((MAX_CSI_LENGTH - CSI.length) / 2)}`;
    expect(renderInPieces(parser, [upToTheCap, "1;1;1;1;1;", "1;1m", "after"])).toBe("after");
    expect(parser.render(`${CSI}0mdone`)).toBe(`${CSI}0mdone`);
  });

  test("cut short by an escape lets that escape be judged", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    const digits = pastTheCsiCap("1");
    expect(parser.render(`${CSI}${digits}${ESC}[0mafter`)).toBe(`${CSI}0mafter`);
    expect(parser.render(`${CSI}${digits}${ESC}]52;c;c2VjcmV0${BEL}after`)).toBe("after");
  });
});
