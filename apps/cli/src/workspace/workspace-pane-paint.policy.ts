import type {
  RioScreenCell,
  RioScreenCellRow,
  RioScreenCellStyle,
  ScreenCursor,
} from "@seatd/screen-engine/rio-screen.types";
import { CSI, isSameStyle, sgrFor } from "@seatd/screen-engine/terminal-style";

const RESET = `${CSI}0m`;
const HIDE_CURSOR = `${CSI}?25l`;
const SHOW_CURSOR = `${CSI}?25h`;
const MAX_TERMINAL_CELLS = 1_000_000;

/** All positions are zero based terminal cells, never string or UTF-16 offsets. */
interface PaneRectangle {
  readonly col: number;
  readonly row: number;
  readonly cols: number;
  readonly rows: number;
}

interface PaneScreen {
  readonly cells: readonly RioScreenCellRow[];
  readonly cursor: ScreenCursor;
  readonly isCursorVisible: boolean;
}

interface PanePaint {
  readonly bytes: string;
  /** Only a focused, visible pane may nominate the outer terminal's cursor. */
  readonly cursor: ScreenCursor | undefined;
}

/** The caller supplies its current physical grid, including space reserved for its own controls. */
interface PanePaintRequest {
  readonly pane: PaneRectangle;
  readonly terminal: { readonly cols: number; readonly rows: number };
  readonly screen: PaneScreen;
  readonly isFocused: boolean;
}

function requireRectangle(request: PanePaintRequest): void {
  const { pane, terminal } = request;
  const dimensions = [pane.col, pane.row, pane.cols, pane.rows, terminal.cols, terminal.rows];
  if (
    dimensions.some((value) => !Number.isSafeInteger(value)) ||
    pane.col < 0 ||
    pane.row < 0 ||
    pane.cols < 1 ||
    pane.rows < 1 ||
    terminal.cols < 1 ||
    terminal.rows < 1 ||
    terminal.cols * terminal.rows > MAX_TERMINAL_CELLS ||
    pane.col + pane.cols > terminal.cols ||
    pane.row + pane.rows > terminal.rows
  ) {
    throw new RangeError("workspace pane must fit inside the current terminal grid");
  }
}

function narrowCell(cell: RioScreenCell): string {
  if (cell.width === 1) {
    return cell.text || " ";
  }
  return " ";
}

/** Pad a row explicitly: CSI K would erase a neighboring pane to its right. */
function paintRow(cells: RioScreenCellRow, cols: number): string {
  let result = "";
  let previous: RioScreenCellStyle | undefined;
  let col = 0;
  while (col < cols) {
    const cell: RioScreenCell | undefined = cells[col];
    if (cell === undefined) {
      result += RESET + " ".repeat(cols - col);
      break;
    }
    if (previous === undefined || !isSameStyle(previous, cell.style)) {
      result += sgrFor(cell.style);
      previous = cell.style;
    }
    if (cell.width === 2 && col + 1 < cols) {
      result += cell.text || "  ";
      col += 2;
    } else {
      // A continuation without its leader or half a wide glyph is a styled blank.
      result += narrowCell(cell);
      col += 1;
    }
  }
  return result + RESET;
}

function projectedCursor(request: PanePaintRequest): ScreenCursor | undefined {
  const { pane, screen, isFocused } = request;
  const { x, y } = screen.cursor;
  if (
    !(isFocused && screen.isCursorVisible && Number.isSafeInteger(x) && Number.isSafeInteger(y)) ||
    x < 0 ||
    y < 0 ||
    x >= pane.cols ||
    y >= pane.rows
  ) {
    return undefined;
  }
  return { x: pane.col + x, y: pane.row + y };
}

/**
 * Compose parsed cells, never an application's escape stream. Every row is addressed
 * and padded inside this rectangle; no erase, query or input-mode setter can escape
 * into a sibling. The owner applies the focused cursor after all pane writes drain.
 */
export function paintWorkspacePane(request: PanePaintRequest): PanePaint {
  requireRectangle(request);
  const { pane, screen } = request;
  let bytes = "";
  for (let row = 0; row < pane.rows; row += 1) {
    bytes += `${CSI}${pane.row + row + 1};${pane.col + 1}H`;
    bytes += paintRow(screen.cells[row] ?? [], pane.cols);
  }
  return { bytes, cursor: projectedCursor(request) };
}

/** Cursor visibility belongs to the complete workspace, not the last pane painted. */
export function finishWorkspacePaint(cursor: ScreenCursor | undefined): string {
  if (cursor === undefined) {
    return HIDE_CURSOR;
  }
  return `${CSI}${cursor.y + 1};${cursor.x + 1}H${SHOW_CURSOR}`;
}

export type { PanePaint, PanePaintRequest, PaneRectangle, PaneScreen };
