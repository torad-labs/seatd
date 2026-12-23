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
  visual(
    "viewport paint and parked cursor",
    `${CSI}1;1H${CSI}0;1;32mok${CSI}0m${CSI}K${CSI}1;3H${CSI}?25h${CSI}?2004h${CSI}24;80H${CSI}?25l${CSI}?2004l`,
  ),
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
  denied("private switch with no allowed modes", `${CSI}?9999;2026h`),
  denied("CSI focus reporting", `${CSI}?1004h`),
  denied("CSI newline mode", `${CSI}20h`),

  denied("CSI bracketed paste query", `${CSI}?2004$p`),
  denied("CSI pasted input delimiters", `${CSI}200~${CSI}201~`),
  denied("CSI window query", `${CSI}18t`),
  denied("CSI DECRQM", `${CSI}?25$p`),
  denied("CSI DECREQTPARM", `${CSI}0x`),
  denied("CSI media copy", `${CSI}5i`),
  denied("CSI intermediate", `${CSI}1 q`),
  denied("ESC with two intermediates", `${ESC}$(C`),
  denied("ESC application keypad", `${ESC}=`),
  denied("ESC charset designation to ASCII", `${ESC}(B`),
  denied("ESC charset designation to DEC line drawing", `${ESC}(0`),
  denied("ESC DECALN", `${ESC}#8`),
  denied("ESC with a space intermediate", `${ESC} F`),
  denied("C1 clipboard write after a cancelled CSI", `${ESC}[${CAN}${C1_OSC}52;c;c2VjcmV0${BEL}`),
  denied("clipboard write embedded in a title", `${OSC}0;t${ESC}]52;c;c2VjcmV0${BEL}`),
  denied("non-allowlisted C1", "\u008d"),
];

/** A full reset is not passed: the resets of every mode the allowlist passes stand in for it. */
const RESET_VECTOR: Vector = {
  name: "ESC reset, stood in for by the allowlist's own resets",
  input: `before${ESC}cafter`,
  safeOutput: `before${SAFE_FULL_RESET}after`,
};

const ALL_VECTORS: readonly Vector[] = [...VISUAL_VECTORS, ...TITLE_VECTORS, ...DENIED_VECTORS, RESET_VECTOR];

test("no chunk boundary changes which controls reach the terminal", () => {
  for (const { name, input, safeOutput } of ALL_VECTORS) {
    for (let cut = 0; cut <= input.length; cut += 1) {
      const pieces = [input.slice(0, cut), input.slice(cut)];
      const output = renderInPieces(new SafeRenderParser({ isSafe: true }), pieces);
      expect(output, `${name} split at ${cut}`).toBe(safeOutput);
    }
  }
});

test("viewport-only modes pass with visual controls but are stripped from ordinary mixed mode switches", () => {
  const { parser, reports } = reportingParser();
  const extra = `${CSI}?1004h${CSI}20h${ESC}=`;
  const visuals = [...VISUAL_VECTORS, ...TITLE_VECTORS, visual("paint-only modes", `a${extra}b`)];
  for (const vector of visuals) {
    expect(parser.render(vector.input, { isViewportPaint: true }), vector.name).toBe(vector.input);
  }
  const sequence = `${CSI}?1004;1002;1006h`;
  expect(parser.render(sequence, { isViewportPaint: true })).toBe(sequence);
  expect(reports).toEqual([]);
  expect(parser.render(`a${sequence}b`)).toBe(`a${CSI}?1002;1006hb`);
  expect(reports).toEqual([{ family: "CSI", length: sequence.length }]);
  expect(parser.render(`${C1_CSI}?25;9999h${CSI}?2004;2026l`)).toBe(`${C1_CSI}?25h${CSI}?2004l`);
  expect(parser.render(`a${extra}b`)).toBe("ab");
  const resets = `${CSI}?1004l${CSI}20l${ESC}>`;
  expect(parser.render(resets)).toBe(resets);
});

test("blocked controls cannot consume an adjacent visual sequence or leak payloads into reports", () => {
  const { parser, reports } = reportingParser();
  const style = `${CSI}1;31mred${CSI}0m`;
  for (const vector of DENIED_VECTORS) {
    expect(renderInPieces(parser, [...vector.input, style]), vector.name).toBe(vector.safeOutput + style);
  }
  // Never log payloads, even when several different controls from one family occur in the stream.
  expect(reports.filter(({ family }) => family === "OSC")).toEqual([
    { family: "OSC", length: `${C1_OSC}1;icon${C1_ST}`.length },
  ]);
  expect(reports.filter(({ family }) => family === "ESC")).toEqual([{ family: "ESC", length: 4 }]);
  expect(new Set(reports.map(({ family }) => family)).size).toBe(reports.length);
});

test("raw rendering is lossless and a sanitized stream (including the full reset) is safe to render again", () => {
  const input = ALL_VECTORS.map((vector) => vector.input).join("");
  const safe = ALL_VECTORS.map((vector) => vector.safeOutput).join("");
  expect(new SafeRenderParser({ isSafe: false }).render(input)).toBe(input);
  expect(new SafeRenderParser({ isSafe: true }).render(input)).toBe(safe);
  const { parser, reports } = reportingParser();
  expect(renderInPieces(parser, [...safe])).toBe(safe);
  expect(reports).toEqual([]);
});

describe("an ESC sequence with intermediates", () => {
  test("cut short by another opener lets that opener be judged", () => {
    const parser = new SafeRenderParser({ isSafe: true });
    expect(parser.render(`${ESC}(${ESC}]52;c;c2VjcmV0${BEL}after`)).toBe("after");
    expect(parser.render(`${ESC}(${C1_OSC}52;c;c2VjcmV0${BEL}after`)).toBe("after");
    expect(parser.render(`${ESC}(${CSI}1;31mred`)).toBe(`${CSI}1;31mred`);
    expect(parser.render(`before${ESC}(\nafter`)).toBe("before\nafter");
  });
});
