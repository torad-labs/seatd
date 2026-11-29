import { CSI, isSameStyle, sgrFor } from "@seatd/screen-engine/terminal-style";
import type { GridSize } from "#kernel/grid-size.ts";
import { contentHash } from "./content-hash.policy.ts";
import type {
  CanonicalScreen,
  CellStyle,
  ScreenPaintOptions,
  SnapshotCell,
  ViewportOrigin,
  ViewportPaint,
} from "./screen.types.ts";
import { DEFAULT_CELL_STYLE } from "./screen.types.ts";

/**
 * The crop and the paint: what one client smaller than the canonical grid sees
 * (`screen/Viewport.kt`). One PTY permits one application reflow: the latest interactive attach
 * sets its size, while read-only watchers observe an independent crop without resizing the seat.
 * Canonical resizing is the server's decision, never this file's.
 *
 * WHAT THE PAINT EMITS, and the one thing it never does: absolute cursor addressing per row, one
 * absolute SGR per style run, the row's cropped text, `CSI 0m` and `CSI K` to clear that row's
 * tail, then an absolute cursor address and its visibility. Each paint first states the canonical
 * keyboard, mouse, focus and paste input modes, so viewers send the bytes the seat expects. Every run starts from
 * `CSI 0m` and states everything, because the client's terminal state when a paint lands is not knowable from
 * here. Never `CSI 2J`, `CSI 1J` or `CSI 3J`: those are not clipped by DECSTBM, so they erase the
 * banner row the attach client reserves below its viewport (`attach/Cli.kt:88-93`). A render that
 * only addresses rows 1..viewport.rows cannot reach it.
 *
 * THE CROP COUNTS TERMINAL COLUMNS, not characters: it walks the engine's cell snapshot, so a wide
 * glyph consumes its continuation and a crop edge that would cut one emits a space instead, in
 * either direction (`screen/Viewport.kt:132-182`). Trailing blanks with no attribute at all are
 * dropped, because `CSI K` reproduces them — keyed on the untouched style, so a cell with a
 * background colour stays (`screen/Viewport.kt:220-226`). The plain frame stays the source for
 * readScreen and hashing; the paint reads the cells, once per paint, never on the chunk path.
 */

const SGR_DEFAULT_SEQUENCE = `${CSI}0m`;
const ERASE_TO_LINE_END = `${CSI}K`;
const CURSOR_SHOW = `${CSI}?25h`;
const CURSOR_HIDE = `${CSI}?25l`;
const BRACKETED_PASTE_ON = `${CSI}?2004h`;
const BRACKETED_PASTE_OFF = `${CSI}?2004l`;

/** A cell the snapshot does not carry: never written, one column, the untouched style. */
const MISSING_CELL: SnapshotCell = { chars: "", width: 1, style: DEFAULT_CELL_STYLE };

function axisOrigin(cursor: number, axis: { view: number; canonical: number }): number {
  const maxOrigin = Math.max(axis.canonical - axis.view, 0);
  if (cursor < axis.view) {
    return 0;
  }
  return Math.min(cursor - axis.view + 1, maxOrigin);
}

/**
 * One cropped row with its style runs. Rows past the grid paint nothing before the row's closing
 * `CSI 0m` and `CSI K`, so a viewport taller than the seat still clears those lines on the client.
 */
function paintRow(
  screen: CanonicalScreen,
  view: { origin: ViewportOrigin; viewportRow: number; viewport: GridSize },
): { readonly text: string; readonly columns: number } {
  const source = view.origin.row + view.viewportRow;
  if (source >= screen.grid.rows) {
    return { text: "", columns: 0 };
  }
  const cropped = cropRow(screen.cells[source] ?? [], {
    originCol: view.origin.col,
    cols: view.viewport.cols,
    canonicalCols: screen.grid.cols,
  });
  const columns = cropped.slice(0, nonblankEnd(cropped)).reduce((width, cell) => width + cell.width, 0);
  return { text: paintCells(cropped), columns };
}

/** Can erase-to-end-of-line reproduce this cell for free: blank text and no attribute at all. */
function isErasableBlank(cell: SnapshotCell): boolean {
  return (cell.chars === "" || cell.chars === " ") && cell.style.isDefault;
}

/**
 * The cursor lands where the canonical cursor maps into this crop. When it maps outside, because the
 * crop is panned away from it, it is parked at the viewport's last cell and hidden, so no client
 * shows a cursor at a position that means nothing (`screen/Viewport.kt:238-253`).
 */
function cursorAddress(
  screen: CanonicalScreen,
  view: { viewport: GridSize; origin: ViewportOrigin },
): string {
  const col = screen.cursor.col - view.origin.col;
  const row = screen.cursor.row - view.origin.row;
  const isInView = col >= 0 && col < view.viewport.cols && row >= 0 && row < view.viewport.rows;
  if (!isInView) {
    return `${CSI}${view.viewport.rows};${view.viewport.cols}H${CURSOR_HIDE}`;
  }
  if (screen.modes.isCursorVisible) {
    return `${CSI}${row + 1};${col + 1}H${CURSOR_SHOW}`;
  }
  return `${CSI}${row + 1};${col + 1}H${CURSOR_HIDE}`;
}

/**
 * A cropped row's text in its style runs, each run opened by one absolute SGR, with its trailing
 * blanks left to the erase that follows it, or to a terminal that never wrote them.
 */
function nonblankEnd(cropped: readonly SnapshotCell[]): number {
  let last = cropped.length;
  while (last > 0) {
    const cell = cropped[last - 1];
    if (cell !== undefined && isErasableBlank(cell)) {
      last -= 1;
    } else {
      break;
    }
  }
  return last;
}

export function paintCells(cropped: readonly SnapshotCell[]): string {
  const last = nonblankEnd(cropped);
  let painted = "";
  let current: CellStyle | undefined;
  for (let index = 0; index < last; index += 1) {
    const cell = cropped[index];
    if (cell !== undefined) {
      if (current === undefined || !isSameStyle(current, cell.style)) {
        painted += sgrFor(cell.style);
        current = cell.style;
      }
      painted += cell.chars;
    }
  }
  return painted;
}

/**
 * The crop origin, as a pure function of the screen and the viewport size: keep the cursor in view,
 * otherwise show the top left. Stateless on purpose, so every client sharing a screen and a
 * viewport size shares one origin and one paint (`screen/Viewport.kt:77-100`).
 */
export function cropOrigin(screen: CanonicalScreen, viewport: GridSize): ViewportOrigin {
  return {
    col: axisOrigin(screen.cursor.col, { view: viewport.cols, canonical: screen.grid.cols }),
    row: axisOrigin(screen.cursor.row, { view: viewport.rows, canonical: screen.grid.rows }),
  };
}

/**
 * One row cropped to the viewport, by terminal column. A crop edge never emits half a wide glyph:
 * an origin landing on a continuation, or a last column holding a leader, emits a space keeping
 * the cut cell's style. Skipping is keyed on width alone, never on empty text — a never-written
 * blank is also empty, at width 1, and skipping empties would eat every blank in the row
 * (`screen/Viewport.kt:132-182`).
 */
export function cropRow(
  row: readonly SnapshotCell[],
  crop: { originCol: number; cols: number; canonicalCols: number },
): SnapshotCell[] {
  const cropped: SnapshotCell[] = [];
  const end = Math.min(crop.originCol + crop.cols, crop.canonicalCols);
  let col = crop.originCol;
  while (col < end) {
    const cell = row[col] ?? MISSING_CELL;
    if (cell.width === 0) {
      cropped.push({ chars: " ", width: 1, style: cell.style });
      col += 1;
    } else if (cell.width === 2 && col + 1 < end) {
      cropped.push(cell);
      col += 2;
    } else if (cell.width === 2) {
      cropped.push({ chars: " ", width: 1, style: cell.style });
      col += 1;
    } else if (cell.chars === "") {
      cropped.push({ chars: " ", width: 1, style: cell.style });
      col += 1;
    } else {
      cropped.push(cell);
      col += 1;
    }
  }
  return cropped;
}

/**
 * One complete paint. Complete, not incremental: a viewport attach sends this instead of replaying
 * the raw ring, which can begin mid escape sequence (`screen/Viewport.kt:186-200`).
 *
 * Bounded by construction: exactly `viewport.rows` row headers and that many `CSI K`, at most one
 * SGR per style run, plus one cursor address and a bounded input-mode checkpoint. Nothing here scales with
 * how much the seat has printed.
 */
export function paintViewport(
  screen: CanonicalScreen,
  viewport: GridSize,
  options?: ScreenPaintOptions,
): ViewportPaint {
  const origin = cropOrigin(screen, viewport);
  const parts: string[] = [];
  const shouldRestoreInputModes = options?.shouldRestoreInputModes !== false;
  if (shouldRestoreInputModes && screen.inputModes !== undefined) {
    // Mouse reporting stays off while cells from different crops could share the receiver's display.
    parts.push(`\u0018${CSI}?9;1000;1002;1003l`);
  } else if (screen.modes.isBracketedPaste) {
    parts.push(BRACKETED_PASTE_ON);
  } else {
    parts.push(BRACKETED_PASTE_OFF);
  }
  for (let row = 0; row < viewport.rows; row += 1) {
    parts.push(`${CSI}${row + 1};1H`);
    const painted = paintRow(screen, { origin, viewportRow: row, viewport });
    parts.push(painted.text, SGR_DEFAULT_SEQUENCE);
    // With autowrap pending the cursor still occupies the last printed column. CSI K there
    // would erase that final cell instead of clearing anything beyond the text.
    if (painted.columns < viewport.cols) {
      parts.push(ERASE_TO_LINE_END);
    }
  }
  if (shouldRestoreInputModes && screen.inputModes !== undefined) {
    parts.push(screen.inputModes);
  }
  parts.push(cursorAddress(screen, { viewport, origin }));
  const bytes = parts.join("");
  let mouseEncoding: "legacy" | "utf8" | "sgr" = "legacy";
  if (screen.inputModes?.includes(`${CSI}?1005h`)) {
    mouseEncoding = "utf8";
  }
  if (screen.inputModes?.includes(`${CSI}?1006h`)) {
    mouseEncoding = "sgr";
  }
  const viewportInput = { ...origin, mouseEncoding };
  const isFocusReporting = screen.inputModes?.includes(`${CSI}?1004h`) === true;
  return {
    bytes,
    viewportInput,
    isFocusReporting,
    digest: contentHash(`${origin.col},${origin.row}:${bytes}`),
  };
}
