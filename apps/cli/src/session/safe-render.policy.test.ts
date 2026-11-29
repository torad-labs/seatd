import { describe, expect, test } from "bun:test";
import {
  BEL,
  C1_CSI,
  C1_DCS,
  C1_OSC,
  C1_ST,
  CAN,
  CSI,
  ESC,
  OSC,
  renderInPieces,
  reportingParser,
  ST,
} from "./_safe-render-fixtures.ts";
import { SafeRenderParser } from "./safe-render.policy.ts";
import { SAFE_FULL_RESET } from "./terminal-units.policy.ts";

/**
 * The legacy `SafeRenderTest` vectors (`attach/SafeRenderTest.kt`), byte for byte, with one
 * departure: cursor visibility, bracketed paste mode and the modes that decide what the mouse does pass,
 * because the seat's mouse must work as in a plain terminal. Other private sequences stay denied.
 */

interface Vector {
  readonly name: string;
  readonly input: string;
  readonly safeOutput: string;
}

function visual(name: string, sequence: string): Vector {
  return { name, input: sequence, safeOutput: sequence };
}

/** A plain-text title survives whole, with the text around it. */
function preserved(name: string, sequence: string): Vector {
  return { name, input: `before${sequence}after`, safeOutput: `before${sequence}after` };
}

function denied(name: string, sequence: string): Vector {
  return { name, input: `before${sequence}after`, safeOutput: "beforeafter" };
}

const VISUAL_VECTORS: readonly Vector[] = [
  visual("unicode and allowed C0", "plain\tline\ncarriage\rback\b"),
  visual("SGR", `${CSI}1;31mred${CSI}0m`),
  visual("C1 SGR", `${C1_CSI}32mgreen${C1_CSI}0m`),
  visual("cursor motion", `${CSI}2A${CSI}3C`),
  visual("cursor position", `${CSI}10;4H${CSI}8d`),
  visual("erase", `${CSI}2J${CSI}0K${CSI}4X`),
  visual("insert delete", `${CSI}2@${CSI}3P${CSI}1L${CSI}1M`),
  visual("scroll tab repeat", `${CSI}2S${CSI}1T${CSI}2I${CSI}1Z${CSI}0g${CSI}3b`),
  visual("CSI save restore", `${CSI}s${CSI}u`),
  visual("ESC visual motions", `${ESC}7${ESC}8${ESC}D${ESC}E${ESC}M`),
  visual("CSI cursor visibility", `${CSI}?25h${CSI}?25l`),
  visual("C1 CSI cursor visibility", `${C1_CSI}?25l${C1_CSI}?25h`),
  visual("CSI bracketed paste mode", `${CSI}?2004h${CSI}?2004l`),
  visual("C1 CSI bracketed paste mode", `${C1_CSI}?2004l${C1_CSI}?2004h`),
  visual(
    "the seat's mouse tracking and encodings, alone or together",
    `${CSI}?1002;1006h${CSI}?1003h${CSI}?1015h${CSI}?9h${CSI}?1000l${CSI}?1005l`,
  ),
  visual(
    "the alternate screen, alternate scroll and cursor keys",
    `${CSI}?1049;1007h${CSI}?1h${CSI}?47l${CSI}?1047l`,
  ),
  visual("cursor visibility beside a seat mode", `${CSI}?25;1049h${CSI}?2004;1002l`),
  visual("ESC numeric keypad, the default", `${ESC}>`),
  visual(
    "motion, position, erase and SGR whose parameter is newline mode's 20",
    `${CSI}20Cx${CSI}20Gy${CSI}20d${CSI}20X${CSI}20P${CSI}20m`,
  ),
  visual("CSI newline mode reset", `${CSI}20l`),
];

const TITLE_VECTORS: readonly Vector[] = [
  preserved("OSC 0 icon+title BEL survives", `${OSC}0;title${BEL}`),
  preserved("OSC 2 title ST survives", `${OSC}2;title${ST}`),
  preserved("C1 OSC 0 title survives", `${C1_OSC}0;title${C1_ST}`),
];

const DENIED_VECTORS: readonly Vector[] = [
  denied("C1 OSC 1 icon-name stays blocked", `${C1_OSC}1;icon${C1_ST}`),
  denied("OSC 52 clipboard set", `${OSC}52;c;c2VjcmV0${BEL}`),
  denied("OSC 52 clipboard query", `${OSC}52;c;?${BEL}`),
  denied("vendor OSC", `${OSC}1337;File=secret${BEL}`),
  denied("DCS DECRQSS", `${ESC}P$q"q${ST}`),
  denied("C1 DCS XTGETTCAP", `${C1_DCS}+q544e${C1_ST}`),
  denied("DCS SIXEL", `${ESC}PqSIXEL${ST}`),
  denied("APC", `${ESC}_payload${ST}`),
  denied("PM", `${ESC}^payload${ST}`),
  denied("SOS", `${ESC}Xpayload${ST}`),
  denied("CSI primary DA", `${CSI}c`),
  denied("CSI CPR DSR", `${CSI}6n`),
  denied("CSI private DSR", `${CSI}?6n`),

  denied("CSI private 25 with another final", `${CSI}?25m`),
  denied("CSI private marker after a parameter", `${CSI}25?h`),
  denied("CSI mouse mode query", `${CSI}?1000$p`),
  denied("CSI mouse mode with an empty parameter", `${CSI}?1000;h`),
  denied("CSI focus reporting", `${CSI}?1004h`),
  denied("CSI newline mode", `${CSI}20h`),

  denied("CSI bracketed paste query", `${CSI}?2004$p`),
  denied("CSI pasted input delimiters", `${CSI}200~${CSI}201~`),
  denied("CSI window query", `${CSI}18t`),
  denied("CSI DECRQM", `${CSI}?25$p`),
  denied("CSI DECREQTPARM", `${CSI}0x`),
  denied("CSI media copy", `${CSI}5i`),
  denied("CSI intermediate", `${CSI}1 q`),
  denied("ESC application keypad", `${ESC}=`),
  denied("ESC charset designation to ASCII", `${ESC}(B`),
  denied("ESC charset designation to DEC line drawing", `${ESC}(0`),
  denied("ESC DECALN", `${ESC}#8`),
  denied("ESC with a space intermediate", `${ESC} F`),
  denied("ESC with two intermediates", `${ESC}$(C`),
  denied("non-allowlisted C1", "\u008d"),
];

/** A full reset is not passed: the resets of every mode the allowlist passes stand in for it. */
const RESET_VECTOR: Vector = {
  name: "ESC reset, stood in for by the allowlist's own resets",
  input: `before${ESC}cafter`,
  safeOutput: `before${SAFE_FULL_RESET}after`,
};

const ALL_VECTORS: readonly Vector[] = [...VISUAL_VECTORS, ...TITLE_VECTORS, ...DENIED_VECTORS, RESET_VECTOR];

describe("the --safe sanitizer", () => {
  for (const vector of ALL_VECTORS) {
    test(`keeps allowed terminal state and drops the rest: ${vector.name}`, () => {
      expect(new SafeRenderParser({ isSafe: true }).render(vector.input)).toBe(vector.safeOutput);
    });
  }

  test("the stand-in for a full reset is made only of what the allowlist itself passes", () => {
    expect(new SafeRenderParser({ isSafe: true }).render(SAFE_FULL_RESET)).toBe(SAFE_FULL_RESET);
  });

  test("without --safe every vector passes byte for byte", () => {
    for (const vector of ALL_VECTORS) {
      expect(new SafeRenderParser({ isSafe: false }).render(vector.input)).toBe(vector.input);
    }
  });
});

describe("the --safe sanitizer across chunks and smuggling", () => {
  test("a hostile sequence split across chunks stays dropped, and a split SGR stays whole", () => {
    expect(
      renderInPieces(new SafeRenderParser({ isSafe: true }), [ESC, "]52;c;", "c2Vj", "cmV0", BEL, "after"]),
    ).toBe("after");
    expect(renderInPieces(new SafeRenderParser({ isSafe: true }), [ESC, 'P$q"q', ESC, "\\", "after"])).toBe(
      "after",
    );
    expect(renderInPieces(new SafeRenderParser({ isSafe: true }), [ESC, "[1;31", "mred", ESC, "[0m"])).toBe(
      `${CSI}1;31mred${CSI}0m`,
    );
  });

  test("a CAN that aborts a CSI cannot smuggle a C1 clipboard write through", () => {
    const attack = `${ESC}[${CAN}${C1_OSC}52;c;c2VjcmV0${BEL}`;
    expect(new SafeRenderParser({ isSafe: true }).render(attack)).toBe("");
    expect(
      renderInPieces(new SafeRenderParser({ isSafe: true }), [
        `${ESC}[${CAN}`,
        `${C1_OSC}52;c;`,
        `c2VjcmV0${BEL}`,
      ]),
    ).toBe("");
  });

  test("a title whose text embeds a control character is dropped, not passed", () => {
    const smuggle = `${OSC}0;t${ESC}]52;c;c2VjcmV0${BEL}`;
    expect(new SafeRenderParser({ isSafe: true }).render(smuggle)).toBe("");
  });

  test("a reset drops a sequence torn by skipped output, so the fresh frame after it renders", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    expect(parser.render(`${OSC}52;c;`)).toBe("");
    parser.reset();
    expect(parser.render(`${OSC}0;title${BEL}frame`)).toBe(`${OSC}0;title${BEL}frame`);
  });
});

describe("an ESC sequence with intermediates", () => {
  test("is dropped to its final byte, split across chunks or not", () => {
    // What ncurses writes to reset attributes: the charset designation, then SGR 0.
    expect(new SafeRenderParser({ isSafe: true }).render(`${ESC}(B${CSI}m`)).toBe(`${CSI}m`);
    expect(renderInPieces(new SafeRenderParser({ isSafe: true }), [ESC, "(", "B", "after"])).toBe("after");
    expect(renderInPieces(new SafeRenderParser({ isSafe: true }), [ESC, "$", "(", "C", "after"])).toBe(
      "after",
    );
  });

  test("is reported once, with its whole length", () => {
    const { parser, reports } = reportingParser();
    expect(parser.render(`a${ESC}$(Cb`)).toBe("ab");
    expect(reports).toEqual([{ family: "ESC", length: 4 }]);
  });

  test("cut short by another opener lets that opener be judged", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    expect(parser.render(`${ESC}(${ESC}]52;c;c2VjcmV0${BEL}after`)).toBe("after");
    expect(parser.render(`${ESC}(${C1_OSC}52;c;c2VjcmV0${BEL}after`)).toBe("after");
    expect(parser.render(`${ESC}(${CSI}1;31mred`)).toBe(`${CSI}1;31mred`);
    expect(parser.render(`before${ESC}(\nafter`)).toBe("before\nafter");
  });
});

describe("what the sanitizer reports", () => {
  test("a drop is reported once per family, with a length and never the payload", () => {
    const { parser, reports } = reportingParser();
    parser.render(`${OSC}52;c;c2VjcmV0${BEL}${OSC}52;c;again${BEL}`);
    expect(reports.map((report) => report.family)).toEqual(["OSC"]);
    expect(reports[0]?.length ?? 0).toBeGreaterThan(0);
  });

  test("a legacy viewport paint passes whole and is never reported as blocked", () => {
    const { parser, reports } = reportingParser();
    const paint = `${CSI}1;1H${CSI}0;1;32mok${CSI}0m${CSI}K${CSI}1;3H${CSI}?25h${CSI}?2004h`;
    const parked = `${CSI}24;80H${CSI}?25l${CSI}?2004l`;
    expect(parser.render(paint + parked)).toBe(paint + parked);
    expect(reports).toEqual([]);
  });

  test("a cursor visibility switch split across chunks passes whole", () => {
    expect(renderInPieces(new SafeRenderParser({ isSafe: true }), [ESC, "[?", "2", "5", "l", "after"])).toBe(
      `${CSI}?25lafter`,
    );
  });

  test("a bracketed paste mode switch split across chunks passes whole", () => {
    const { parser, reports } = reportingParser();
    expect(renderInPieces(parser, [ESC, "[?", "20", "04", "h", "after"])).toBe(`${CSI}?2004hafter`);
    expect(renderInPieces(parser, [C1_CSI, "?20", "04", "l"])).toBe(`${C1_CSI}?2004l`);
    expect(reports).toEqual([]);
  });

  test("a blocked private sequence is reported with its whole length", () => {
    const { parser, reports } = reportingParser();
    expect(parser.render(`a${CSI}?1004hb`)).toBe("ab");
    expect(reports).toEqual([{ family: "CSI", length: `${CSI}?1004h`.length }]);
  });
});

describe("what a generated viewport paint may switch beyond seat output", () => {
  const extra = `${CSI}?1004h${CSI}20h${ESC}=`;

  test("focus reporting, newline mode and the application keypad turn on only inside a paint", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    expect(parser.render(`a${extra}b`, { isViewportPaint: true })).toBe(`a${extra}b`);
    expect(parser.render(`a${extra}b`)).toBe("ab");
  });

  test("their resets ask the terminal for nothing and pass everywhere, as the daemon's mode checkpoint holds them", () => {
    const resets = `${CSI}?1004l${CSI}20l${ESC}>`;
    expect(new SafeRenderParser({ isSafe: true }).render(resets)).toBe(resets);
  });

  test("the seat's own mouse modes pass with or without a paint", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    const mouse = `${CSI}?9;1000;1002;1003l${CSI}?1000h`;
    expect(parser.render(mouse)).toBe(mouse);
    expect(parser.render(mouse, { isViewportPaint: true })).toBe(mouse);
  });
});

describe("a mode switch that names modes outside the allowlist", () => {
  test("passes the modes the allowlist names, as a terminal keeps the modes it knows, and reports the drop", () => {
    const { parser, reports } = reportingParser();
    const sequence = `${CSI}?1004;1002;1006h`;
    expect(parser.render(`a${sequence}b`)).toBe(`a${CSI}?1002;1006hb`);
    expect(reports).toEqual([{ family: "CSI", length: sequence.length }]);
    expect(parser.render(`${C1_CSI}?25;9999h${CSI}?2004;2026l`)).toBe(`${C1_CSI}?25h${CSI}?2004l`);
  });

  test("passes whole inside a paint when the paint may switch every mode in it", () => {
    const { parser, reports } = reportingParser();
    expect(parser.render(`${CSI}?1004;1002h`, { isViewportPaint: true })).toBe(`${CSI}?1004;1002h`);
    expect(reports).toEqual([]);
  });

  test("is dropped whole when it names none of the allowlist's modes", () => {
    expect(new SafeRenderParser({ isSafe: true }).render(`a${CSI}?9999;2026hb`)).toBe("ab");
  });
});
