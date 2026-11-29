import type { GridSize } from "#kernel/grid-size.ts";
import { createInputModes, type MemoryInputModes } from "./memory-input-modes.memory.ts";
import type { CursorPosition, SnapshotCell, SnapshotRow } from "./screen.types.ts";
import { DEFAULT_CELL_STYLE } from "./screen.types.ts";
import { cellWidth } from "./screen-cell-width.policy.ts";

const BLANK = " ";

/** The three modes the in-memory screen tracks, set and cleared as the program asks. */
interface MemoryModes {
  isAlternateScreen: boolean;
  isCursorVisible: boolean;
  isBracketedPaste: boolean;
}

function blankCell(): SnapshotCell {
  return { chars: "", width: 1, style: DEFAULT_CELL_STYLE };
}

function blankGrid(size: GridSize): SnapshotCell[][] {
  return Array.from({ length: size.rows }, () => Array.from({ length: size.cols }, () => blankCell()));
}

function rowAt(state: ScreenState, row: number): SnapshotCell[] {
  const existing = state.grid[row];
  if (existing !== undefined) {
    return existing;
  }
  const created = Array.from({ length: state.cols }, () => blankCell());
  state.grid[row] = created;
  return created;
}

function cellText(cell: SnapshotCell): string {
  if (cell.chars === "") {
    return BLANK;
  }
  return cell.chars;
}

function renderRow(cells: readonly SnapshotCell[]): string {
  let line = "";
  for (const cell of cells) {
    if (cell.width !== 0) {
      line += cellText(cell);
    }
  }
  return line.trimEnd();
}

function scrollUp(state: ScreenState): void {
  const removed = state.grid.shift();
  if (removed !== undefined && !state.modes.isAlternateScreen) {
    state.history.push(renderRow(removed));
    if (state.history.length > state.scrollbackLines) {
      state.history.shift();
    }
  }
  state.grid.push(Array.from({ length: state.cols }, () => blankCell()));
}

/** Whether a character `width` columns wide no longer fits on the cursor's row. */
function overflowsRow(state: ScreenState, width: 1 | 2): boolean {
  if (width === 2) {
    return state.cursor.col + 1 >= state.cols;
  }
  return state.cursor.col >= state.cols;
}

/** Writing over half of a wide glyph blanks the other half, so no orphan leader or spacer stays. */
function blankPartnerOfOverwritten(
  state: ScreenState,
  row: SnapshotCell[],
  current: SnapshotCell | undefined,
): void {
  const { col } = state.cursor;
  if (current?.width === 0 && col > 0) {
    row[col - 1] = blankCell();
  } else if (current?.width === 2 && col + 1 < state.cols) {
    row[col + 1] = blankCell();
  }
}

function writeWide(state: ScreenState, row: SnapshotCell[], character: string): void {
  const { col } = state.cursor;
  const next = row[col + 1];
  if (next?.width === 2 && col + 2 < state.cols) {
    row[col + 2] = blankCell();
  }
  row[col] = { chars: character, width: 2, style: DEFAULT_CELL_STYLE };
  row[col + 1] = { chars: "", width: 0, style: DEFAULT_CELL_STYLE };
  state.cursor = { col: col + 2, row: state.cursor.row };
}

function writeNarrow(
  state: ScreenState,
  row: SnapshotCell[],
  character: string,
  replaced: SnapshotCell | undefined,
): void {
  const { col } = state.cursor;
  const next = row[col + 1];
  if (replaced?.width !== 2 && next?.width === 0) {
    row[col + 1] = blankCell();
  }
  row[col] = { chars: character, width: 1, style: DEFAULT_CELL_STYLE };
  state.cursor = { col: col + 1, row: state.cursor.row };
}

function copyRow(state: ScreenState, source: readonly SnapshotCell[], target: SnapshotCell[]): void {
  for (let col = 0; col < state.cols; col += 1) {
    const cell = source[col] ?? blankCell();
    target[col] = { chars: cell.chars, width: cell.width, style: cell.style };
  }
}

/** After a resize, a spacer with no leader before it and a leader with no room for its spacer go blank. */
function blankBrokenGlyphs(state: ScreenState, target: SnapshotCell[]): void {
  for (let col = 0; col < state.cols; col += 1) {
    const cell = target[col];
    if (cell?.width === 0 && (col === 0 || target[col - 1]?.width !== 2)) {
      target[col] = blankCell();
    } else if (cell?.width === 2 && col + 1 >= state.cols) {
      target[col] = blankCell();
    }
  }
}

export interface ScreenState {
  readonly history: string[];
  readonly scrollbackLines: number;
  cols: number;
  rows: number;
  grid: SnapshotCell[][];
  cursor: CursorPosition;
  replies: string[];
  readonly modes: MemoryModes;
  readonly inputModes: MemoryInputModes;
  /** An escape sequence the last feed ended inside of, parsed with the next feed's text. */
  pendingEscape: string;
  /** Set by a parsed begin of a synchronized update, cleared by a parsed end. */
  isSyncBegun: boolean;
  /** While a synchronized update holds back later chunks: their text, not yet parsed. */
  held: string | undefined;
  /**
   * The grid as text, as it stands. Only a feed, a tick and a resize change the grid, and each ends by
   * rendering it here, so a read answers from this and never walks the grid again.
   */
  lastFrame: string;
  isDisposed: boolean;
}

export function renderFrame(state: ScreenState): string {
  let frame = "";
  for (let row = 0; row < state.rows; row += 1) {
    frame += `${renderRow(state.grid[row] ?? [])}\n`;
  }
  return frame;
}

export function createScreenState(size: GridSize): ScreenState {
  const state: ScreenState = {
    history: [],
    scrollbackLines: 10_000,
    cols: size.cols,
    rows: size.rows,
    grid: blankGrid(size),
    cursor: { col: 0, row: 0 },
    replies: [],
    modes: { isAlternateScreen: false, isCursorVisible: true, isBracketedPaste: false },
    inputModes: createInputModes(),
    pendingEscape: "",
    isSyncBegun: false,
    held: undefined,
    lastFrame: "",
    isDisposed: false,
  };
  state.lastFrame = renderFrame(state);
  return state;
}

export function snapshotGrid(state: ScreenState): SnapshotRow[] {
  return Array.from({ length: state.rows }, (_cell, row) => {
    const source = state.grid[row] ?? [];
    return Array.from({ length: state.cols }, (_slot, col) => {
      const cell = source[col];
      if (cell === undefined) {
        return blankCell();
      }
      return { chars: cell.chars, width: cell.width, style: cell.style };
    });
  });
}

export function newline(state: ScreenState): void {
  if (state.cursor.row + 1 >= state.rows) {
    scrollUp(state);
    state.cursor = { col: state.cursor.col, row: state.rows - 1 };
    return;
  }
  state.cursor = { col: state.cursor.col, row: state.cursor.row + 1 };
}

export function write(state: ScreenState, character: string): void {
  const width = cellWidth(character);
  if (width === 2 && state.cols < 2) {
    rowAt(state, state.cursor.row)[state.cursor.col] = blankCell();
    state.cursor = { col: state.cursor.col + 1, row: state.cursor.row };
    return;
  }
  if (overflowsRow(state, width)) {
    state.cursor = { col: 0, row: state.cursor.row };
    newline(state);
  }
  const row = rowAt(state, state.cursor.row);
  const replaced = row[state.cursor.col];
  blankPartnerOfOverwritten(state, row, replaced);
  if (width === 2) {
    writeWide(state, row, character);
    return;
  }
  writeNarrow(state, row, character, replaced);
}

export function clearAll(state: ScreenState): void {
  state.grid = blankGrid(state);
}

export function eraseToLineEnd(state: ScreenState): void {
  const row = rowAt(state, state.cursor.row);
  for (let column = state.cursor.col; column < state.cols; column += 1) {
    row[column] = blankCell();
  }
}

export function moveTo(state: ScreenState, position: CursorPosition): void {
  state.cursor = {
    col: Math.min(Math.max(position.col, 0), state.cols - 1),
    row: Math.min(Math.max(position.row, 0), state.rows - 1),
  };
}

/** Keeps what fits of the old grid, repairs the glyphs the new width cut in two, and re-renders the frame. */
export function resizeScreen(state: ScreenState, next: GridSize): void {
  const kept = state.grid;
  state.cols = next.cols;
  state.rows = next.rows;
  state.grid = blankGrid(next);
  for (let row = 0; row < state.rows; row += 1) {
    const target = rowAt(state, row);
    copyRow(state, kept[row] ?? [], target);
    blankBrokenGlyphs(state, target);
  }
  moveTo(state, state.cursor);
  state.lastFrame = renderFrame(state);
}
