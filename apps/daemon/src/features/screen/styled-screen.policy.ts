import { CSI, isSameStyle, sgrFor } from "@seatd/screen-engine/terminal-style";
import { type CellStyle, DEFAULT_CELL_STYLE, type SnapshotCell, type SnapshotRow } from "./screen.types.ts";

const RESET = `${CSI}0m`;
const BLANK = " ";

/** A blank a row may end in without losing anything: no text and no attribute. */
function isPlainBlank(cell: SnapshotCell): boolean {
  return (cell.chars === "" || cell.chars === BLANK) && cell.style.isDefault;
}

/** A cell's text, a space for one nothing was written to. */
function glyphOf(cell: SnapshotCell): string {
  if (cell.chars === "") {
    return BLANK;
  }
  return cell.chars;
}

/** How many of the row's cells come before its trailing plain blanks. */
function keptLength(row: SnapshotRow): number {
  let end = row.length;
  while (end > 0) {
    const cell = row[end - 1];
    if (cell === undefined || !isPlainBlank(cell)) {
      break;
    }
    end -= 1;
  }
  return end;
}

/**
 * One row as `tmux capture-pane -e` prints a line: its text, an absolute SGR wherever the style changes from the
 * one before (the row starting from the default), and a reset at its end when its last run was styled. A wide
 * character's continuation cell adds nothing, and a cell nothing was written to reads as a space.
 */
function styledRow(row: SnapshotRow): string {
  const shown = row.slice(0, keptLength(row)).filter((cell) => cell.width !== 0);
  let text = "";
  let current: CellStyle = DEFAULT_CELL_STYLE;
  for (const cell of shown) {
    if (!isSameStyle(current, cell.style)) {
      text += sgrFor(cell.style);
      current = cell.style;
    }
    text += glyphOf(cell);
  }
  if (!current.isDefault) {
    text += RESET;
  }
  return text;
}

/**
 * The visible screen with its styles, for a caller that tells a harness's dim placeholder from typed text by
 * its attributes: one line per grid row, joined and ended by `\n` as the plain frame is.
 */
export function styledScreenText(rows: readonly SnapshotRow[]): string {
  return `${rows.map(styledRow).join("\n")}\n`;
}
