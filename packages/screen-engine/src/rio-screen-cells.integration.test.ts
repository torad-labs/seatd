// Integration test: the cell snapshot of the real native library. Build it first with build-native.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { encoder, sgr, TEST_TIMEOUT_MS } from "./_screen-test-support.ts";
import { RioScreen } from "./rio-screen.ts";
import type { RioScreenCell } from "./rio-screen.types.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const UNFINISHED_ESCAPE_FEEDS = 100;
const DIGITS_PER_FEED = 1000;
const DEFAULT_STYLE = {
  fgKind: 0,
  bgKind: 0,
  fg: -1,
  bg: -1,
  isBold: false,
  isDim: false,
  isItalic: false,
  isUnderline: false,
  isBlink: false,
  isInverse: false,
  isInvisible: false,
  isStrikethrough: false,
  isOverline: false,
  underlineStyle: 0,
  underlineColorKind: 0,
  underlineColor: -1,
  isDefault: true,
} as const;

describe("the screen engine's cell snapshot", () => {
  test("narrow and wide glyphs, spacers and blanks keep their widths and untouched styles", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode("ab界"));
    const rows = screen.cells();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveLength(10);
    const blank: RioScreenCell = { text: "", width: 1, style: DEFAULT_STYLE };
    const expected: RioScreenCell[] = [
      { text: "a", width: 1, style: DEFAULT_STYLE },
      { text: "b", width: 1, style: DEFAULT_STYLE },
      { text: "界", width: 2, style: DEFAULT_STYLE },
      { text: "", width: 0, style: DEFAULT_STYLE },
      blank,
    ];
    expect(rows[0]?.slice(0, expected.length)).toEqual(expected);
    expect(rows[1]?.[0]).toEqual(blank);
  });

  test("an unfinished escape sequence can span many feeds and the screen keeps answering", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode("\x1b["));
    for (let chunk = 0; chunk < UNFINISHED_ESCAPE_FEEDS; chunk += 1) {
      screen.feed(encoder.encode("5".repeat(DIGITS_PER_FEED)));
    }
    screen.feed(encoder.encode("mA"));
    const cell = screen.cells()[0]?.[0];
    expect(cell?.text).toBe("A");
    expect(cell?.style.isOverline).toBe(false);
  });
});

describe("the screen engine's cell snapshot of an overlined run", () => {
  test("overline and foreground survive only their own resets, in SGR parameter order", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode(`A${sgr("53")}B${sgr("31")}C${sgr("55")}D${sgr("0")}E`));
    const red = { ...DEFAULT_STYLE, fgKind: 1, fg: 1, isDefault: false };
    const expected = [
      { text: "A", style: DEFAULT_STYLE },
      { text: "B", style: { ...DEFAULT_STYLE, isOverline: true, isDefault: false } },
      { text: "C", style: { ...red, isOverline: true } },
      { text: "D", style: red },
      { text: "E", style: DEFAULT_STYLE },
    ];
    expect(screen.cells()[0]?.slice(0, expected.length)).toMatchObject(expected);
    screen.feed(encoder.encode(`\r\n${sgr("1;53")}X${sgr("0")}Y${sgr("0;53")}A${sgr("53;0")}B`));
    const [before, after] = screen.cells();
    expect(before?.slice(0, expected.length)).toMatchObject(expected);
    expect(after?.[0]?.style).toMatchObject({ isOverline: true, isBold: true });
    expect(after?.[1]?.style).toEqual(DEFAULT_STYLE);
    expect(after?.[2]?.style).toMatchObject({ isOverline: true, isBold: false });
    expect(after?.[3]?.style).toEqual(DEFAULT_STYLE);
  });
});

describe("the screen engine's cell snapshot of operands that look like attributes", () => {
  test("indexed, RGB and underline operands do not set or clear overline", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    const colors = `${sgr("38;5;53")}A${sgr("38;2;53;0;0")}B`;
    screen.feed(encoder.encode(`${colors}${sgr("53")}${sgr("38;2;0;55;0")}C${sgr("38;5;55")}D`));
    const [first] = screen.cells();
    const expected = [
      { text: "A", style: { fgKind: 1, fg: 53, isOverline: false } },
      { text: "B", style: { fgKind: 2, fg: 0x35_00_00, isOverline: false } },
      { text: "C", style: { fgKind: 2, fg: 0x00_37_00, isOverline: true } },
      { text: "D", style: { fgKind: 1, fg: 55, isOverline: true } },
    ];
    expect(first?.slice(0, expected.length)).toMatchObject(expected);
    screen.feed(encoder.encode("\x1b[55m\x1b[53;4mA\x1b[4:0mB"));
    const next = screen.cells()[0]?.slice(expected.length, expected.length + 2);
    expect(next).toMatchObject([
      { text: "A", style: { isOverline: true, isUnderline: true, fg: 55 } },
      { text: "B", style: { isOverline: true, isUnderline: false, fg: 55 } },
    ]);
  });
});
