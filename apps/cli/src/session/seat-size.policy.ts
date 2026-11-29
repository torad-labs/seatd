import type { TerminalDimensions } from "../adapters/tty/tty.adapter.ts";

/**
 * The bounds the daemon checks a size against before it takes it. Copied from the daemon's
 * `kernel/grid-size.ts` on purpose, as the legacy client copied them (`attach/Cli.kt:410-417`): the
 * attach app cannot import the daemon, and the daemon still checks every size it is sent.
 */
export interface GridTier {
  /** What the size is the size of, for the line that says it was capped. */
  readonly label: string;
  readonly minCols: number;
  readonly minRows: number;
  readonly maxCols: number;
  readonly maxRows: number;
  readonly maxCells: number;
}

/** A viewport: what an operator's window could plausibly be (`screen/Geometry.kt:58-59,101-103`). */
export const VIEWPORT_TIER: GridTier = {
  label: "a viewport",
  minCols: 2,
  minRows: 1,
  maxCols: 500,
  maxRows: 200,
  maxCells: 100_000,
};

/** The seat's own grid, which a `--raw` resize sets (`screen/Geometry.kt:41-43,58-59`). */
export const CANONICAL_TIER: GridTier = {
  label: "a seat's grid",
  minCols: 2,
  minRows: 1,
  maxCols: 1000,
  maxRows: 500,
  maxCells: 200_000,
};

/**
 * The size inside `tier` closest to the window: each axis brought into its range, then the rows give
 * ground to the cell cap, since a window is far more often wide than tall (`attach/Cli.kt:443-455`). A
 * window already inside the tier comes back as it is.
 */
export function fitToTier(window: TerminalDimensions, tier: GridTier): TerminalDimensions {
  const cols = Math.min(Math.max(window.cols, tier.minCols), tier.maxCols);
  const rows = Math.min(Math.max(window.rows, tier.minRows), tier.maxRows);
  const cellCappedRows = Math.max(tier.minRows, Math.floor(tier.maxCells / cols));
  const fitted = { cols, rows: Math.min(rows, cellCappedRows) };
  if (fitted.cols === window.cols && fitted.rows === window.rows) {
    return window;
  }
  return fitted;
}

/** The line that tells the operator the seat is not the window's size, and why. */
export function fittedNotice(fit: {
  readonly window: TerminalDimensions;
  readonly fitted: TerminalDimensions;
  readonly tier: GridTier;
}): string {
  const { window, fitted, tier } = fit;
  return (
    `attach: the window is ${window.cols}x${window.rows}, and ${tier.label} is ${tier.minCols}x${tier.minRows} ` +
    `to ${tier.maxCols}x${tier.maxRows} with at most ${tier.maxCells.toLocaleString("en-US")} cells, ` +
    `so the seat is drawn at ${fitted.cols}x${fitted.rows}`
  );
}
