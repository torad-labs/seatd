import { err, ok, type Result } from "./result.ts";

function checkAxis(
  raw: unknown,
  range: { axis: GridAxis; min: number; max: number },
): Result<number, GridSizeFailure> {
  const { axis, min, max } = range;
  if (typeof raw !== "number") {
    return err({ kind: "notANumber", axis });
  }
  if (!Number.isFinite(raw)) {
    return err({ kind: "notFinite", axis });
  }
  if (!Number.isInteger(raw)) {
    return err({ kind: "notWhole", axis });
  }
  if (raw < min || raw > max) {
    return err({ kind: "outOfRange", axis, min, max });
  }
  return ok(raw);
}

/** A terminal grid that passed `parseGridSize`. */
interface GridSize {
  readonly cols: number;
  readonly rows: number;
}

/** The bounds one grid may occupy. A tier, not a knob (`screen/Geometry.kt:44-56`). */
interface GridLimits {
  readonly maxCols: number;
  readonly maxRows: number;
  readonly maxCells: number;
}

/** The grid every seat's PTY and screen are born at (`screen/Geometry.kt:29-30`). */
const CANONICAL_GRID_SIZE: GridSize = { cols: 80, rows: 24 };

/** The canonical tier: what one seat's screen may cost the daemon (`screen/Geometry.kt:41-43`). */
const CANONICAL_GRID_LIMITS: GridLimits = { maxCols: 1000, maxRows: 500, maxCells: 200_000 };

/** The viewport tier: what an operator's terminal could plausibly be (`screen/Geometry.kt:101-103`). */
const VIEWPORT_GRID_LIMITS: GridLimits = { maxCols: 500, maxRows: 200, maxCells: 100_000 };

/** Library floors, so the PTY and the screen never disagree on a one-column grid (`screen/Geometry.kt:58-59`). */
const MIN_GRID_COLS = 2;
const MIN_GRID_ROWS = 1;

type GridAxis = "cols" | "rows";

type GridSizeFailure =
  | { readonly kind: "notANumber"; readonly axis: GridAxis }
  | { readonly kind: "notFinite"; readonly axis: GridAxis }
  | { readonly kind: "notWhole"; readonly axis: GridAxis }
  | { readonly kind: "outOfRange"; readonly axis: GridAxis; readonly min: number; readonly max: number }
  | { readonly kind: "tooManyCells"; readonly maxCells: number };

/** Wire values, unchecked. */
interface RawGridSize {
  readonly cols: unknown;
  readonly rows: unknown;
}

/**
 * The one validator every wire-supplied grid passes through. Each axis must be a finite whole
 * number inside its range, and the cell product must fit the tier (`screen/Geometry.kt:113-185`).
 */
function parseGridSize(
  raw: RawGridSize,
  limits: GridLimits = CANONICAL_GRID_LIMITS,
): Result<GridSize, GridSizeFailure> {
  const cols = checkAxis(raw.cols, { axis: "cols", min: MIN_GRID_COLS, max: limits.maxCols });
  if (!cols.ok) {
    return cols;
  }
  const rows = checkAxis(raw.rows, { axis: "rows", min: MIN_GRID_ROWS, max: limits.maxRows });
  if (!rows.ok) {
    return rows;
  }
  if (cols.value * rows.value > limits.maxCells) {
    return err({ kind: "tooManyCells", maxCells: limits.maxCells });
  }
  return ok({ cols: cols.value, rows: rows.value });
}

/** One step of a replay as its size sees it: output, which keeps the size, or a resize to a new one. */
type ReplaySizeStep = { readonly kind: "output" } | { readonly kind: "resize"; readonly size: GridSize };

/** The size a replay leaves its screen at: its last resize's, else the size it opens at. */
function replayEndSize(replay: {
  readonly size: GridSize;
  readonly steps: readonly ReplaySizeStep[];
}): GridSize {
  for (let index = replay.steps.length - 1; index >= 0; index -= 1) {
    const step = replay.steps[index];
    if (step?.kind === "resize") {
      return step.size;
    }
  }
  return replay.size;
}

export type { GridAxis, GridLimits, GridSize, GridSizeFailure, RawGridSize };
export { CANONICAL_GRID_SIZE, parseGridSize, replayEndSize, VIEWPORT_GRID_LIMITS };
