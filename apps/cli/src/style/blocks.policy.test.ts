import { describe, expect, test } from "bun:test";
import { fieldLines, markLine, panel, tableLines } from "./blocks.policy.ts";
import type { Look } from "./look.policy.ts";
import { plainText, toned } from "./paint.policy.ts";

const WIDE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const ASCII: Look = { ...WIDE, isAscii: true };
const NARROW = { width: 20, row: 40, kept: 15 } as const;

describe("fields", () => {
  test("begin every value at one column, two spaces after the widest label", () => {
    const lines = fieldLines([
      { label: "pid", value: ["42"] },
      { label: "observation", value: ["3 processes"] },
    ]).map(plainText);
    expect(lines).toEqual(["pid          42", "observation  3 processes"]);
  });
});

describe("panel", () => {
  test("frames its lines with the title on the top edge, every row as wide as the frame", () => {
    const drawn = panel({ title: [toned("name", "busy")], body: [["a"], ["longer row"]], look: WIDE }).map(
      plainText,
    );
    expect(drawn).toEqual(["╭─ busy ─────╮", "│ a          │", "│ longer row │", "╰────────────╯"]);
  });

  test("is as wide as the look allows, cutting a row that does not fit with the ellipsis", () => {
    const body = [["x".repeat(NARROW.row)]];
    const drawn = panel({ title: ["t"], body, look: { ...WIDE, width: NARROW.width } }).map(plainText);
    expect(drawn.map((line) => Bun.stringWidth(line))).toEqual([NARROW.width, NARROW.width, NARROW.width]);
    const [, row] = drawn;
    expect(row).toBe(`│ ${"x".repeat(NARROW.kept)}… │`);
  });

  test("is drawn in ASCII when the look asks", () => {
    const drawn = panel({ title: ["t"], body: [["a"]], look: ASCII }).map(plainText);
    expect(drawn).toEqual(["+- t -+", "| a   |", "+-----+"]);
  });
});

describe("marks and tables", () => {
  test("a done line starts with a check mark, a refused one with a cross, in ASCII as + and x", () => {
    expect(plainText(markLine({ look: WIDE, isDone: true, text: ["started"] }))).toBe("✓ started");
    expect(plainText(markLine({ look: ASCII, isDone: false, text: ["refused"] }))).toBe("x refused");
  });

  test("a table lines its columns up under its head", () => {
    const lines = tableLines({
      head: ["SEAT", "OUTCOME"],
      rows: [
        ["a", "ok"],
        ["longer", "failed"],
      ],
    }).map(plainText);
    expect(lines).toEqual(["SEAT    OUTCOME", "a       ok", "longer  failed"]);
  });
});
