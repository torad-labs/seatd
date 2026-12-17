import { CSI, sgrFor } from "@seatd/screen-engine/terminal-style";
import {
  type CanonicalScreen,
  type CellStyle,
  DEFAULT_CELL_STYLE,
  type ScreenCheckpointCursor,
  type ScreenCheckpointState,
  type SnapshotCell,
  type SnapshotRow,
} from "./screen.types.ts";
import { cropRow, paintCells } from "./viewport.policy.ts";

/*
 * A checkpoint: bytes that redraw a seat's screen on a new screen of the same size, which is what the
 * terminal holder keeps so the next daemon can rebuild the screen without the seat's whole output
 * (20-terminal-holder.md section 5). The screen it builds must go on as the old one would: fed what
 * follows the checkpoint, it matches the screen that kept parsing. So it draws what the engine
 * reports: the modes a client mirrors, every cell in its style, the saved cursor and the cursor each
 * with its pen and a pending wrap, the scroll region, and the primary screen under an alternate one.
 * Each row is addressed absolutely and only its written cells are drawn, since the screen it lands on
 * is blank: no erase is needed, and none could take the last column of a full row back, as `CSI K`
 * after a pending wrap does.
 *
 * A pending wrap is drawn by printing the last cell of the cursor's row again, which leaves the
 * cursor where a full row leaves it. Origin mode and the scroll region are set after the cells and
 * before the cursor, since each homes it; autowrap goes off after the last print.
 *
 * The engine reports as not redrawable a screen whose next bytes would act on state no redraw says: a
 * character set other than ASCII, custom tab stops, or a parser inside a string it has already acted on. The
 * service draws no checkpoint then. State the engine does not report at all is not restored: hyperlinks,
 * the cursor shape, window titles. The service prepends bounded primary scrollback and appends the bytes
 * the parser is part way through.
 */

const ALTERNATE_SCREEN_ON = `${CSI}?1049h`;
const BRACKETED_PASTE_ON = `${CSI}?2004h`;
const SGR_DEFAULT = `${CSI}0m`;
const CURSOR_SHOW = `${CSI}?25h`;
const CURSOR_HIDE = `${CSI}?25l`;
const ORIGIN_MODE_ON = `${CSI}?6h`;
const AUTOWRAP_OFF = `${CSI}?7l`;
const INSERT_MODE_ON = `${CSI}4h`;
const SAVE_CURSOR = "\u001b7";

function modesOf(screen: CanonicalScreen): string {
  let modes = "";
  if (screen.modes.isAlternateScreen) {
    modes += ALTERNATE_SCREEN_ON;
  }
  if (screen.modes.isBracketedPaste) {
    modes += BRACKETED_PASTE_ON;
  }
  return modes;
}

function rowsOf(
  cells: readonly SnapshotRow[],
  grid: { readonly cols: number; readonly rows: number },
): string {
  let rows = "";
  for (let row = 0; row < grid.rows; row += 1) {
    const painted = paintCells(
      cropRow(cells[row] ?? [], { originCol: 0, cols: grid.cols, canonicalCols: grid.cols }),
    );
    if (painted !== "") {
      rows += `${CSI}${row + 1};1H${painted}`;
    }
  }
  return rows;
}

const DEFAULT_STYLE: CellStyle = { ...DEFAULT_CELL_STYLE };

/**
 * The glyph whose print leaves a cursor on the last column with a wrap pending, and the column it starts at: the
 * last cell, or the leader of the wide glyph that ends there. A cell nothing was written to prints as a space.
 */
function lastGlyph(cells: SnapshotRow, cols: number): { readonly col: number; readonly cell: SnapshotCell } {
  const last = cells[cols - 1];
  const leader = cells[cols - 2];
  if (last?.width === 0 && leader?.width === 2) {
    return { col: cols - 2, cell: leader };
  }
  const cell = last ?? { chars: " ", width: 1, style: DEFAULT_STYLE };
  if (cell.chars === "") {
    return { col: cols - 1, cell: { ...cell, chars: " " } };
  }
  return { col: cols - 1, cell };
}

/** The grid a cursor stands in, and the first row its addresses count from. */
interface Placement {
  readonly cells: readonly SnapshotRow[];
  readonly cols: number;
  readonly firstRow: number;
}

/**
 * Moves the cursor to `cursor` and leaves it as the program had it: a wrap pending where one was, which the
 * print of the last glyph again brings about, and its pen in force.
 */
function placeCursor(cursor: ScreenCheckpointCursor, where: Placement): string {
  const row = cursor.row - where.firstRow + 1;
  let placed = `${CSI}${row};${cursor.col + 1}H`;
  if (cursor.isWrapPending) {
    const glyph = lastGlyph(where.cells[cursor.row] ?? [], where.cols);
    placed = `${CSI}${row};${glyph.col + 1}H${sgrFor(glyph.cell.style)}${glyph.cell.chars}`;
    if (cursor.pen.isDefault) {
      return `${placed}${SGR_DEFAULT}`;
    }
  }
  if (cursor.pen.isDefault) {
    return placed;
  }
  return `${placed}${sgrFor(cursor.pen)}`;
}

function isDefaultCursor(cursor: ScreenCheckpointCursor): boolean {
  return cursor.col === 0 && cursor.row === 0 && !cursor.isWrapPending && cursor.pen.isDefault;
}

/** The primary screen's cells and cursor, drawn before the alternate screen is entered, or nothing when it is blank. */
function primaryOf(
  state: ScreenCheckpointState,
  grid: { readonly cols: number; readonly rows: number },
): string {
  const { primary } = state;
  if (primary === undefined) {
    return "";
  }
  const cells = rowsOf(primary.cells, grid);
  if (cells === "" && isDefaultCursor(primary.cursor)) {
    return "";
  }
  const place = { cells: primary.cells, cols: grid.cols, firstRow: 0 };
  let cursor = "";
  if (!isDefaultCursor(primary.cursor)) {
    cursor = placeCursor(primary.cursor, place);
  }
  return `${cells}${SGR_DEFAULT}${cursor}${SGR_DEFAULT}`;
}

/** DECSC with the saved cursor's position and pen, which a fresh screen already holds when it is the default. */
function savedCursorOf(state: ScreenCheckpointState, place: Placement): string {
  if (isDefaultCursor(state.savedCursor)) {
    return "";
  }
  let reset = SGR_DEFAULT;
  if (state.savedCursor.pen.isDefault) {
    reset = "";
  }
  return `${placeCursor(state.savedCursor, place)}${SAVE_CURSOR}${reset}`;
}

/** The scroll region, origin mode, the cursor and what must follow its last print, in the order that keeps each. */
function cursorOf(screen: CanonicalScreen, state: ScreenCheckpointState, place: Placement): string {
  const { top, bottom } = state.scrollRegion;
  const isRegionDefault = top === 0 && bottom === screen.grid.rows;
  let drawn = "";
  if (!isRegionDefault) {
    drawn += `${CSI}${top + 1};${bottom}r`;
  }
  let at = place;
  if (state.isOriginMode) {
    drawn += ORIGIN_MODE_ON;
    at = { ...place, firstRow: top };
  }
  drawn += placeCursor(state.cursor, at);
  if (!state.isAutowrap) {
    drawn += AUTOWRAP_OFF;
  }
  if (state.isInsertMode) {
    drawn += INSERT_MODE_ON;
  }
  if (screen.modes.isCursorVisible) {
    return `${drawn}${CURSOR_SHOW}`;
  }
  return `${drawn}${CURSOR_HIDE}`;
}

/**
 * The escape sequences that redraw `screen` on a blank screen of its own size, and leave it with the
 * state `state` reports. Only for a state the engine calls redrawable.
 */
export function renderCheckpoint(screen: CanonicalScreen, state: ScreenCheckpointState): string {
  const place = { cells: screen.cells, cols: screen.grid.cols, firstRow: 0 };
  let beneath = "";
  if (screen.modes.isAlternateScreen) {
    beneath = primaryOf(state, screen.grid);
  }
  // Entering the alternate screen blanks it, so the primary one is drawn first.
  return [
    beneath,
    modesOf(screen),
    rowsOf(screen.cells, screen.grid),
    SGR_DEFAULT,
    savedCursorOf(state, place),
    cursorOf(screen, state, place),
  ].join("");
}
