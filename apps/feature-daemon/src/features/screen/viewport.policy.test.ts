import { describe, expect, test } from "bun:test";
import type { CanonicalScreen, CellStyle, SnapshotCell, SnapshotRow } from "./screen.types.ts";
import { DEFAULT_CELL_STYLE } from "./screen.types.ts";
import { createMemoryScreenEngine } from "./screen-engine-factory.memory.ts";
import { cropOrigin, cropRow, paintViewport } from "./viewport.policy.ts";

const ESC = "\u001b";
const DEFAULT_RUN = `${ESC}[0m${ESC}[39m${ESC}[49m`;
const RED_RUN = `${ESC}[0m${ESC}[31m${ESC}[49m`;
const BLUE_BG_RUN = `${ESC}[0m${ESC}[39m${ESC}[44m`;

function styleWith(overrides: Partial<CellStyle>): CellStyle {
  return { ...DEFAULT_CELL_STYLE, ...overrides };
}

const RED = styleWith({ fgKind: 1, fg: 1, isDefault: false });
const BLUE_BG = styleWith({ bgKind: 1, bg: 4, isDefault: false });

function narrow(character: string, style: CellStyle = DEFAULT_CELL_STYLE): SnapshotCell {
  return { chars: character, width: 1, style };
}

function blankStyled(style: CellStyle): SnapshotCell {
  return { chars: "", width: 1, style };
}

function wide(character: string, style: CellStyle = DEFAULT_CELL_STYLE): SnapshotCell[] {
  return [
    { chars: character, width: 2, style },
    { chars: "", width: 0, style },
  ];
}

function textCells(text: string, cols: number): SnapshotRow {
  const cells: SnapshotCell[] = [];
  for (const character of text) {
    cells.push(narrow(character));
  }
  while (cells.length < cols) {
    cells.push(narrow(""));
  }
  return cells;
}

function screenOf(rows: readonly string[], cursor: { col: number; row: number }): CanonicalScreen {
  const cols = 10;
  return {
    frame: `${rows.join("\n")}\n`,
    cells: rows.map((row) => textCells(row, cols)),
    grid: { cols, rows: rows.length },
    cursor,
    modes: { isAlternateScreen: false, isCursorVisible: true, isBracketedPaste: false },
  };
}

function cellScreen(
  cells: readonly SnapshotRow[],
  cursor: { col: number; row: number },
  grid: { cols: number; rows: number },
): CanonicalScreen {
  return {
    frame: "\n",
    cells,
    grid,
    cursor,
    modes: { isAlternateScreen: false, isCursorVisible: true, isBracketedPaste: false },
  };
}

function croppedText(cropped: readonly SnapshotCell[]): string {
  return cropped.map((cell) => cell.chars).join("");
}

describe("cropOrigin", () => {
  test("a viewport as large as the grid shows the top left", () => {
    const screen = screenOf(["abcdefghij", "klmnopqrst"], { col: 9, row: 1 });
    expect(cropOrigin(screen, { cols: 10, rows: 2 })).toEqual({ col: 0, row: 0 });
  });

  test("the origin pans only as far as the cursor demands", () => {
    const screen = screenOf(["abcdefghij", "klmnopqrst", "uvwxyz0123"], { col: 7, row: 2 });
    expect(cropOrigin(screen, { cols: 4, rows: 2 })).toEqual({ col: 4, row: 1 });
  });

  test("the origin never runs off the grid", () => {
    const screen = screenOf(["abcdefghij", "klmnopqrst"], { col: 40, row: 9 });
    expect(cropOrigin(screen, { cols: 4, rows: 2 })).toEqual({ col: 6, row: 0 });
  });
});

describe("cropRow", () => {
  test("a crop takes the viewport's columns from the origin", () => {
    const row = textCells("abcdefghij", 10);
    expect(croppedText(cropRow(row, { originCol: 4, cols: 3, canonicalCols: 10 }))).toBe("efg");
  });

  test("a wide glyph inside the crop keeps its leader and consumes its spacer", () => {
    const row: SnapshotRow = [narrow("a"), ...wide("界"), narrow("b")];
    const cropped = cropRow(row, { originCol: 0, cols: 4, canonicalCols: 4 });
    expect(croppedText(cropped)).toBe("a界b");
    expect(cropped.length).toBe(row.length - 1);
  });

  test("a wide glyph cut by the right edge becomes a space", () => {
    const row: SnapshotRow = [narrow("a"), ...wide("界"), narrow("b")];
    const cropped = cropRow(row, { originCol: 0, cols: 2, canonicalCols: 4 });
    expect(croppedText(cropped)).toBe("a ");
    expect(cropped[1]?.width).toBe(1);
  });

  test("a crop starting on a continuation emits a space for the orphaned half", () => {
    const row: SnapshotRow = [narrow("a"), ...wide("界"), narrow("b")];
    const cropped = cropRow(row, { originCol: 2, cols: 2, canonicalCols: 4 });
    expect(croppedText(cropped)).toBe(" b");
  });

  test("empty blanks are spaces, never skipped: skipping empties would eat the row", () => {
    const row: SnapshotRow = [narrow(""), narrow(""), narrow("")];
    const cropped = cropRow(row, { originCol: 0, cols: 3, canonicalCols: 3 });
    expect(croppedText(cropped)).toBe("   ");
    expect(cropped.length).toBe(row.length);
  });
});

/** Which rows and columns a paint addresses. */
function paintAddressingTests(): void {
  test("every viewport row is addressed absolutely and cleared to its end", () => {
    const screen = screenOf(["hello", "world"], { col: 5, row: 1 });
    const paint = paintViewport(screen, { cols: 10, rows: 2 });
    expect(paint.bytes).toBe(
      `${ESC}[?2004l${ESC}[1;1H${DEFAULT_RUN}hello${ESC}[0m${ESC}[K${ESC}[2;1H${DEFAULT_RUN}world${ESC}[0m${ESC}[K${ESC}[2;6H${ESC}[?25h`,
    );
  });

  test("a smaller viewport paints the crop, not the canonical screen", () => {
    const screen = screenOf(["abcdefghij", "klmnopqrst", "uvwxyz0123"], { col: 7, row: 2 });
    const paint = paintViewport(screen, { cols: 4, rows: 2 });
    expect(paint.bytes).toContain("opqr");
    expect(paint.bytes).toContain("yz01");
    expect(paint.bytes).not.toContain("abcd");
  });

  test("rows past the end of the grid are painted empty", () => {
    const screen = screenOf(["only"], { col: 0, row: 0 });
    const paint = paintViewport(screen, { cols: 4, rows: 3 });
    expect(paint.bytes).toBe(
      `${ESC}[?2004l${ESC}[1;1H${DEFAULT_RUN}only${ESC}[0m${ESC}[2;1H${ESC}[0m${ESC}[K${ESC}[3;1H${ESC}[0m${ESC}[K${ESC}[1;1H${ESC}[?25h`,
    );
  });
}

/** How a paint states styles, and how it handles wide glyphs at a crop edge. */
function paintStyleTests(): void {
  test("a styled run paints its own absolute SGR after the default run", () => {
    const screen = cellScreen(
      [[narrow("a", RED), narrow("b", RED), narrow("c"), narrow("d")]],
      { col: 0, row: 0 },
      { cols: 4, rows: 1 },
    );
    const paint = paintViewport(screen, { cols: 4, rows: 1 });
    expect(paint.bytes).toBe(
      `${ESC}[?2004l${ESC}[1;1H${RED_RUN}ab${DEFAULT_RUN}cd${ESC}[0m${ESC}[1;1H${ESC}[?25h`,
    );
  });

  test("a trailing cell with a non-default background is kept, not trimmed", () => {
    const screen = cellScreen(
      [[narrow("a"), blankStyled(BLUE_BG), narrow("")]],
      { col: 0, row: 0 },
      { cols: 3, rows: 1 },
    );
    const paint = paintViewport(screen, { cols: 3, rows: 1 });
    expect(paint.bytes).toBe(
      `${ESC}[?2004l${ESC}[1;1H${DEFAULT_RUN}a${BLUE_BG_RUN} ${ESC}[0m${ESC}[K${ESC}[1;1H${ESC}[?25h`,
    );
  });

  test("a wide glyph inside the viewport paints whole", () => {
    const screen = cellScreen(
      [[narrow("a"), ...wide("界"), narrow("b")]],
      { col: 0, row: 0 },
      { cols: 4, rows: 1 },
    );
    const paint = paintViewport(screen, { cols: 4, rows: 1 });
    expect(paint.bytes).toBe(`${ESC}[?2004l${ESC}[1;1H${DEFAULT_RUN}a界b${ESC}[0m${ESC}[1;1H${ESC}[?25h`);
  });

  test("a styled wide glyph cut by the crop edge paints a space in its style", () => {
    const screen = cellScreen(
      [[narrow("a"), ...wide("界", RED), narrow("b")]],
      { col: 0, row: 0 },
      { cols: 4, rows: 1 },
    );
    const paint = paintViewport(screen, { cols: 2, rows: 1 });
    expect(paint.bytes).toBe(
      `${ESC}[?2004l${ESC}[1;1H${DEFAULT_RUN}a${RED_RUN} ${ESC}[0m${ESC}[1;1H${ESC}[?25h`,
    );
  });

  test("a crop starting mid-glyph paints a space for the orphaned half", () => {
    const screen = cellScreen(
      [[narrow("a"), ...wide("界"), narrow("b")]],
      { col: 3, row: 0 },
      { cols: 4, rows: 1 },
    );
    const paint = paintViewport(screen, { cols: 2, rows: 1 });
    expect(paint.bytes).toBe(`${ESC}[?2004l${ESC}[1;1H${DEFAULT_RUN} b${ESC}[0m${ESC}[1;2H${ESC}[?25h`);
  });
}

/** What a paint never emits, where it parks the cursor, and what its digest follows. */
function paintCursorAndDigestTests(): void {
  test("a moving crop changes the digest even when every painted cell and cursor byte is identical", () => {
    const rows = ["          ", "          ", "          ", "          "];
    const near = paintViewport(screenOf(rows, { col: 3, row: 1 }), { cols: 4, rows: 2 });
    const far = paintViewport(screenOf(rows, { col: 9, row: 3 }), { cols: 4, rows: 2 });
    expect(near.bytes).toBe(far.bytes);
    expect(near.digest).not.toBe(far.digest);
    expect(far.viewportInput).toEqual({ col: 6, row: 2, mouseEncoding: "legacy" });
  });
  test("the paint never erases the display, which would reach the client's banner row", () => {
    const screen = screenOf(["abcdefghij", "klmnopqrst"], { col: 0, row: 0 });
    const paint = paintViewport(screen, { cols: 4, rows: 2 });
    for (const erase of [`${ESC}[2J`, `${ESC}[1J`, `${ESC}[3J`, `${ESC}[J`]) {
      expect(paint.bytes).not.toContain(erase);
    }
  });

  test("a cursor outside the crop is parked at the last cell and hidden", () => {
    const screen = screenOf(["abcdefghij", "klmnopqrst"], { col: 40, row: 0 });
    const paint = paintViewport(screen, { cols: 4, rows: 2 });
    expect(paint.bytes).toContain(`${ESC}[2;4H${ESC}[?25l`);
  });

  test("a hidden canonical cursor stays hidden in the paint", () => {
    const screen = screenOf(["abc"], { col: 1, row: 0 });
    const paint = paintViewport(
      { ...screen, modes: { ...screen.modes, isCursorVisible: false } },
      { cols: 4, rows: 1 },
    );
    expect(paint.bytes).toContain(`${ESC}[1;2H${ESC}[?25l`);
  });

  test("the digest moves when the crop moves, even on the same canonical text", () => {
    const rows = ["abcdefghij", "klmnopqrst", "uvwxyz0123"];
    const near = paintViewport(screenOf(rows, { col: 0, row: 0 }), { cols: 4, rows: 2 });
    const far = paintViewport(screenOf(rows, { col: 9, row: 2 }), { cols: 4, rows: 2 });
    expect(near.digest).not.toBe(far.digest);
  });

  test("the same screen and viewport paint the same digest", () => {
    const first = paintViewport(screenOf(["abc", "def"], { col: 1, row: 1 }), { cols: 3, rows: 2 });
    const second = paintViewport(screenOf(["abc", "def"], { col: 1, row: 1 }), { cols: 3, rows: 2 });
    expect(second.digest).toBe(first.digest);
    expect(second.bytes).toBe(first.bytes);
  });
}

describe("paintViewport", () => {
  paintAddressingTests();
  paintStyleTests();
  paintCursorAndDigestTests();
});

test("bracketed paste mode is restored on fresh and reused viewport terminals and changes the paint digest", () => {
  const screen = screenOf(["abc"], { col: 1, row: 0 });
  const viewport = { cols: 4, rows: 1 };
  const enabled = { ...screen, modes: { ...screen.modes, isBracketedPaste: true } };
  const on = paintViewport(enabled, viewport);
  const off = paintViewport(screen, viewport);
  using terminal = createMemoryScreenEngine(viewport);
  const encoder = new TextEncoder();
  expect(terminal.modes().isBracketedPaste).toBe(false);
  terminal.feed(encoder.encode(on.bytes));
  expect(terminal.modes().isBracketedPaste).toBe(true);
  expect(terminal.frame()).toBe("abc\n");
  terminal.feed(encoder.encode(off.bytes));
  expect(terminal.modes().isBracketedPaste).toBe(false);
  expect(terminal.frame()).toBe("abc\n");
  expect(on.digest).not.toBe(off.digest);
  expect(paintViewport(enabled, viewport).digest).toBe(on.digest);
  expect(paintViewport(screen, viewport).digest).toBe(off.digest);
  expect(on.bytes).not.toContain(`${ESC}[201~`);
  expect(off.bytes).not.toContain(`${ESC}[201~`);
  expect(screen.modes.isBracketedPaste).toBe(false);
});
