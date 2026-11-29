import { CSI } from "@seatd/screen-engine/terminal-style";
import type { CanonicalScreen } from "./screen.types.ts";
import { cropRow, paintCells } from "./viewport.policy.ts";

/*
 * A checkpoint: bytes that redraw a seat's screen on a new screen of the same size, which is what the
 * terminal holder keeps so the next daemon can rebuild the screen without the seat's whole output
 * (20-terminal-holder.md section 5). It draws what the engine reports: the modes a client mirrors,
 * every cell in its style, then the cursor. Each row is addressed absolutely and only its written
 * cells are drawn, since the screen it lands on is blank: no erase is needed, and none could take
 * the last column of a full row back, as `CSI K` after a pending wrap does.
 *
 * The checkpoint bytes do not restore the scroll region, the pen, the saved cursor or the primary
 * screen under the alternate one. The drawing carries the native pen for raw attach separately, while
 * a rebuilt screen can differ in those states until the program redraws them. The service prepends
 * bounded plain scrollback when checkpointing the primary screen.
 */

const ALTERNATE_SCREEN_ON = `${CSI}?1049h`;
const BRACKETED_PASTE_ON = `${CSI}?2004h`;
const SGR_DEFAULT = `${CSI}0m`;
const CURSOR_SHOW = `${CSI}?25h`;
const CURSOR_HIDE = `${CSI}?25l`;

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

function rowsOf(screen: CanonicalScreen): string {
  const { grid } = screen;
  let rows = "";
  for (let row = 0; row < grid.rows; row += 1) {
    const painted = paintCells(
      cropRow(screen.cells[row] ?? [], { originCol: 0, cols: grid.cols, canonicalCols: grid.cols }),
    );
    if (painted !== "") {
      rows += `${CSI}${row + 1};1H${painted}`;
    }
  }
  return rows;
}

function cursorOf(screen: CanonicalScreen): string {
  const address = `${CSI}${screen.cursor.row + 1};${screen.cursor.col + 1}H`;
  if (screen.modes.isCursorVisible) {
    return `${address}${CURSOR_SHOW}`;
  }
  return `${address}${CURSOR_HIDE}`;
}

/** The escape sequences that redraw `screen` on a blank screen of its own size. */
export function renderCheckpoint(screen: CanonicalScreen): string {
  return `${modesOf(screen)}${rowsOf(screen)}${SGR_DEFAULT}${cursorOf(screen)}`;
}
