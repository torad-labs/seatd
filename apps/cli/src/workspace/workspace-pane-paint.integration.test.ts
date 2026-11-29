import { expect, test } from "bun:test";
import { RioScreen } from "@seatd/screen-engine";
import {
  finishWorkspacePaint,
  type PanePaint,
  type PaneRectangle,
  type PaneScreen,
  paintWorkspacePane,
} from "./workspace-pane-paint.policy.ts";

const encoder = new TextEncoder();
const terminal = { cols: 20, rows: 6 };
const csi = "\u001b[";
const bluePaletteIndex = 4;
const wideContinuationIndex = 4;

function feed(screen: RioScreen, text: string): void {
  screen.feed(encoder.encode(text));
}

function snapshot(screen: RioScreen): PaneScreen {
  return {
    cells: screen.cells(),
    cursor: screen.cursor(),
    isCursorVisible: screen.mode().isCursorVisible,
  };
}

function paint(screen: RioScreen, pane: PaneRectangle, isFocused = false): PanePaint {
  return paintWorkspacePane({ pane, terminal, screen: snapshot(screen), isFocused });
}

test("two styled panes keep their neighbors and the workspace controls intact", () => {
  using outer = new RioScreen(terminal);
  using left = new RioScreen({ cols: 8, rows: 2 });
  using right = new RioScreen({ cols: 6, rows: 2 });
  for (let row = 0; row < terminal.rows; row += 1) {
    feed(outer, `\u001b[${row + 1};1H${"x".repeat(terminal.cols)}`);
  }
  feed(left, "\u001b[1;31;44mA界B");
  feed(right, `${csi}32mRIGHT!`);
  feed(outer, paint(left, { col: 1, row: 1, cols: 8, rows: 2 }).bytes);
  feed(outer, paint(right, { col: 10, row: 1, cols: 6, rows: 2 }).bytes);
  const rows = outer.frame().split("\n");
  expect(rows[0]).toBe("x".repeat(terminal.cols));
  expect(rows[1]).toBe("xA界B    xRIGHT!xxxx");
  expect(rows[2]).toBe("x        x      xxxx");
  expect(rows[5]).toBe("x".repeat(terminal.cols));
  const styled = outer.cells()[1]?.[1];
  expect(styled?.style.fg).toBe(1);
  expect(styled?.style.bg).toBe(bluePaletteIndex);
  expect(styled?.style.isBold).toBe(true);
  expect(outer.cells()[1]?.[2]?.width).toBe(2);
  expect(outer.cells()[1]?.[3]?.width).toBe(0);
});

test("a wide glyph cut by a pane edge and an orphan continuation become blanks", () => {
  using source = new RioScreen({ cols: 8, rows: 1 });
  using outer = new RioScreen(terminal);
  feed(source, "abc界");
  feed(outer, "xxxxxxxxxxxxxxxxxxxx");
  const full = snapshot(source);
  feed(
    outer,
    paintWorkspacePane({
      pane: { col: 0, row: 0, cols: 4, rows: 1 },
      terminal,
      screen: full,
      isFocused: false,
    }).bytes,
  );
  expect(outer.frame().split("\n")[0]).toBe("abc xxxxxxxxxxxxxxxx");
  feed(
    outer,
    paintWorkspacePane({
      pane: { col: 6, row: 0, cols: 2, rows: 1 },
      terminal,
      screen: { ...full, cells: [(full.cells[0] ?? []).slice(wideContinuationIndex)] },
      isFocused: false,
    }).bytes,
  );
  expect(outer.frame().split("\n")[0]).toBe("abc xx  xxxxxxxxxxxx");
});

test("pane composition retains RGB and underline colors", () => {
  using source = new RioScreen({ cols: 5, rows: 2 });
  using outer = new RioScreen(terminal);
  feed(source, `${csi}38;2;17;93;201;48;2;229;41;73m${csi}4:3m${csi}58;2;109;43;19mRGB`);
  feed(outer, paint(source, { col: 1, row: 1, cols: 5, rows: 2 }).bytes);
  expect(outer.cells()[1]?.[1]?.style).toEqual(source.cells()[0]?.[0]?.style);
});

test("pane composition does not replay program queries or input-mode setters", () => {
  using source = new RioScreen({ cols: 8, rows: 2 });
  using outer = new RioScreen(terminal);
  feed(source, `${csi}?1h${csi}?1000h${csi}?1006h${csi}?2004h${csi}?1004h\u001b]52;c;YQ==\u0007${csi}6nA`);
  expect(source.mode().isBracketedPaste).toBe(true);
  expect(source.takeReplies().byteLength).toBeGreaterThan(0);
  feed(outer, paint(source, { col: 1, row: 1, cols: 8, rows: 2 }).bytes);
  expect(outer.frame().split("\n")[1]?.trim()).toBe("A");
  expect(outer.mode().isBracketedPaste).toBe(false);
  expect(outer.takeReplies().byteLength).toBe(0);
  expect(outer.inputModes()).not.toContain("\u001b[?1h");
  expect(outer.inputModes()).not.toContain("\u001b[?1000h");
  expect(outer.inputModes()).not.toContain("\u001b[?1004h");
});

test("the focused pane owns the cursor after a later inactive pane paint", () => {
  using source = new RioScreen({ cols: 5, rows: 2 });
  using outer = new RioScreen(terminal);
  feed(source, "AB");
  const focused = paint(source, { col: 3, row: 2, cols: 5, rows: 2 }, true);
  const inactive = paint(source, { col: 10, row: 1, cols: 5, rows: 2 });
  feed(outer, focused.bytes + inactive.bytes + finishWorkspacePaint(focused.cursor));
  expect(outer.cursor()).toEqual({ x: 5, y: 2 });
  expect(outer.mode().isCursorVisible).toBe(true);
  expect(inactive.cursor).toBeUndefined();
  feed(source, "\u001b[?25l");
  const hidden = paint(source, { col: 3, row: 2, cols: 5, rows: 2 }, true);
  feed(outer, hidden.bytes + finishWorkspacePaint(hidden.cursor));
  expect(outer.mode().isCursorVisible).toBe(false);
});

test("invalid pane geometry is refused before emitting terminal bytes", () => {
  using source = new RioScreen({ cols: 5, rows: 2 });
  for (const pane of [
    { col: -1, row: 0, cols: 5, rows: 2 },
    { col: 18, row: 0, cols: 5, rows: 2 },
    { col: 0, row: 5, cols: 5, rows: 2 },
    { col: 0, row: 0, cols: 0, rows: 2 },
    { col: 0, row: 0, cols: 5, rows: Number.NaN },
  ]) {
    expect(() => paint(source, pane)).toThrow(RangeError);
  }
});
