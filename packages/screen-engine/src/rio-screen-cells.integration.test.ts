// Integration test: the cell snapshot of the real native library. Build it first with build-native.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { encoder, sgr, TEST_TIMEOUT_MS } from "./_screen-test-support.ts";
import { RioScreen } from "./rio-screen.ts";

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
  test("plain text snapshots as narrow cells in the untouched style", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode("ab"));
    const rows = screen.cells();
    expect(rows.length).toBe(2);
    expect(rows[0]?.length).toBe(10);
    expect(rows[0]?.[0]).toEqual({ text: "a", width: 1, style: { ...DEFAULT_STYLE } });
    expect(rows[0]?.[1]).toEqual({ text: "b", width: 1, style: { ...DEFAULT_STYLE } });
    expect(rows[0]?.[2]).toEqual({ text: "", width: 1, style: { ...DEFAULT_STYLE } });
    expect(rows[1]?.[0]).toEqual({ text: "", width: 1, style: { ...DEFAULT_STYLE } });
  });

  test("a styled run carries its colors and leaves the default style", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode(`A${sgr("31")}B${sgr("0")}C`));
    const [first] = screen.cells();
    expect(first?.[0]?.style.isDefault).toBe(true);
    expect(first?.[1]?.text).toBe("B");
    expect(first?.[1]?.style).toMatchObject({ fgKind: 1, fg: 1, isDefault: false });
    expect(first?.[2]?.style.isDefault).toBe(true);
  });

  test("a wide glyph snapshots as a leader and its spacer", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode("界"));
    const [first] = screen.cells();
    expect(first?.[0]).toMatchObject({ text: "界", width: 2 });
    expect(first?.[1]).toMatchObject({ text: "", width: 0 });
    expect(first?.[2]).toMatchObject({ text: "", width: 1 });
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
  test("an overlined run carries the attribute and is not the default style", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode(`A${sgr("53")}B${sgr("0")}C`));
    const [first] = screen.cells();
    expect(first?.[0]?.style.isOverline).toBe(false);
    expect(first?.[0]?.style.isDefault).toBe(true);
    expect(first?.[1]?.text).toBe("B");
    expect(first?.[1]?.style.isOverline).toBe(true);
    expect(first?.[1]?.style.isDefault).toBe(false);
    expect(first?.[2]?.style.isOverline).toBe(false);
    expect(first?.[2]?.style.isDefault).toBe(true);
  });

  test("overline is cleared by SGR 55", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode(`${sgr("53")}X${sgr("55")}Y`));
    const [first] = screen.cells();
    expect(first?.[0]?.style.isOverline).toBe(true);
    expect(first?.[1]?.style.isOverline).toBe(false);
  });

  test("overline is cleared by SGR 0 together with other attributes", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode("\x1b[1;53mX\x1b[0mY"));
    const [first] = screen.cells();
    expect(first?.[0]?.style.isOverline).toBe(true);
    expect(first?.[0]?.style.isBold).toBe(true);
    expect(first?.[1]?.style.isOverline).toBe(false);
    expect(first?.[1]?.style.isBold).toBe(false);
  });

  test("SGR 53 after 0 in the same sequence still enables overline", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode("\x1b[0;53mA"));
    expect(screen.cells()[0]?.[0]?.style.isOverline).toBe(true);
    using other = new RioScreen({ cols: 10, rows: 2 });
    other.feed(encoder.encode("\x1b[53;0mB"));
    expect(other.cells()[0]?.[0]?.style.isOverline).toBe(false);
  });
});

describe("the screen engine's cell snapshot of operands that look like attributes", () => {
  test("an indexed color operand is not an attribute", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode("\x1b[38;5;53mA"));
    const cell = screen.cells()[0]?.[0];
    expect(cell?.style.isOverline).toBe(false);
    expect(cell?.style).toMatchObject({ fgKind: 1, fg: 53 });
  });

  test("RGB operands neither set nor clear overline", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode(`${sgr("38;2;53;0;0")}A${sgr("53")}${sgr("38;2;0;55;0")}B`));
    const [first] = screen.cells();
    expect(first?.[0]?.style.isOverline).toBe(false);
    expect(first?.[1]?.text).toBe("B");
    expect(first?.[1]?.style.isOverline).toBe(true);
  });

  test("cancelling underline by colon subparameter does not clear overline", () => {
    using screen = new RioScreen({ cols: 10, rows: 2 });
    screen.feed(encoder.encode("\x1b[53;4mA\x1b[4:0mB"));
    const [first] = screen.cells();
    expect(first?.[0]?.style.isOverline).toBe(true);
    expect(first?.[1]?.style.isOverline).toBe(true);
  });
});
