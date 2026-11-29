import { describe, expect, test } from "bun:test";
import { cellSafe, cellsOf, padToCells, wrapToCells } from "./cells.policy.ts";
import { cutLine, plainText } from "./paint.policy.ts";

/** Two cells wide each, as a terminal draws CJK. */
const WIDE = "界界界界界";
/** An e with a combining acute, one cell. */
const ACCENTED = "e\u0301";
const CELLS = {
  wideRun: 10,
  accentedRun: 4,
  cut: 5,
  accentedCut: 4,
  roomy: 10,
  narrow: 2,
  pad: 5,
  wrap: 9,
  word: 4,
} as const;
const ACCENTED_KEPT = 3;

describe("cells", () => {
  test("count a wide character as two and a combining mark as none", () => {
    expect(cellsOf(WIDE)).toBe(CELLS.wideRun);
    expect(cellsOf(ACCENTED.repeat(CELLS.accentedRun))).toBe(CELLS.accentedRun);
  });

  test("are counted on the escaped text, so a control character takes the cells its escape is drawn in", () => {
    expect(cellSafe("a\u001b]52;c;x\u0007b")).toBe("a\\u001b]52;c;x\\u0007b");
    expect(cellsOf("\u001b")).toBe("\\u001b".length);
    expect(cellSafe("tab\there\nnext")).toBe("tab here next");
  });
});

describe("cutting", () => {
  test("ends in the ellipsis within the cells, never splitting a wide character or a letter from its mark", () => {
    const cut = (text: string, cells: number, ellipsis = "…"): string =>
      plainText(cutLine([text], { cells, ellipsis }));
    expect(cut(WIDE, CELLS.cut)).toBe("界界…");
    expect(cut(ACCENTED.repeat(CELLS.roomy), CELLS.accentedCut)).toBe(`${ACCENTED.repeat(ACCENTED_KEPT)}…`);
    expect(cut("short", CELLS.roomy)).toBe("short");
    expect(cut("abcdef", CELLS.narrow, "...")).toBe("..");
  });

  test("pads to the cells a wide character fills", () => {
    expect(Bun.stringWidth(padToCells("界", CELLS.pad))).toBe(CELLS.pad);
  });
});

describe("wrapping", () => {
  test("breaks at spaces into lines that fit, and breaks a word longer than a line", () => {
    expect(wrapToCells("one two three four", CELLS.wrap)).toEqual(["one two", "three", "four"]);
    expect(wrapToCells("abcdefghij", CELLS.word)).toEqual(["abcd", "efgh", "ij"]);
  });

  test("leaves the text one line where nothing gives a width", () => {
    expect(wrapToCells("one two three four", undefined)).toEqual(["one two three four"]);
  });
});
