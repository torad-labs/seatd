import { describe, expect, test } from "bun:test";
import { type GridSizeFailure, parseGridSize, replayEndSize, VIEWPORT_GRID_LIMITS } from "./grid-size.ts";

// The geometry validator, from legacy screen/Geometry.kt:113-185.
const MIN_COLS = 2;
const MAX_COLS = 1000;
const MAX_ROWS = 500;
const MAX_CELLS = 200_000;

test("both tiers reject non-numeric, non-finite and fractional values on either axis before range checks", () => {
  const invalid = [
    { value: "80", kind: "notANumber" },
    { value: undefined, kind: "notANumber" },
    { value: Number.NaN, kind: "notFinite" },
    { value: Number.POSITIVE_INFINITY, kind: "notFinite" },
    { value: 80.5, kind: "notWhole" },
    { value: -1.5, kind: "notWhole" },
  ] as const;
  for (const axis of ["cols", "rows"] as const) {
    for (const { value, kind } of invalid) {
      const raw = { cols: 80, rows: 24, [axis]: value };
      const refused = { ok: false, error: { kind, axis } } as const;
      expect(parseGridSize(raw)).toEqual(refused);
      expect(parseGridSize(raw, VIEWPORT_GRID_LIMITS)).toEqual(refused);
    }
  }
});

describe("grid size", () => {
  test("both tiers have the same inclusive floor", () => {
    const minimum = { cols: MIN_COLS, rows: 1 };
    expect(parseGridSize(minimum)).toEqual({ ok: true, value: minimum });
    expect(parseGridSize(minimum, VIEWPORT_GRID_LIMITS)).toEqual({ ok: true, value: minimum });
    expect(parseGridSize({ cols: 1, rows: 1 })).toEqual({
      ok: false,
      error: { kind: "outOfRange", axis: "cols", min: MIN_COLS, max: MAX_COLS },
    });
    expect(parseGridSize({ cols: MIN_COLS, rows: 0 })).toEqual({
      ok: false,
      error: { kind: "outOfRange", axis: "rows", min: 1, max: MAX_ROWS },
    });
  });

  test("every canonical width is bounded by whichever runs out first: rows or cells", () => {
    for (let cols = MIN_COLS; cols <= MAX_COLS; cols += 1) {
      const rows = Math.min(MAX_ROWS, Math.floor(MAX_CELLS / cols));
      const fits = { cols, rows };
      expect(parseGridSize(fits)).toEqual({ ok: true, value: fits });
      let error: GridSizeFailure = { kind: "tooManyCells", maxCells: MAX_CELLS };
      if (rows === MAX_ROWS) {
        error = { kind: "outOfRange", axis: "rows", min: 1, max: MAX_ROWS };
      }
      expect({ cols, parsed: parseGridSize({ cols, rows: rows + 1 }) }).toEqual({
        cols,
        parsed: { ok: false, error },
      });
    }
    expect(parseGridSize({ cols: MAX_COLS + 1, rows: 1 })).toEqual({
      ok: false,
      error: { kind: "outOfRange", axis: "cols", min: MIN_COLS, max: MAX_COLS },
    });
  });

  test("a full viewport fits but growing either axis exceeds its own bound", () => {
    const maximum = { cols: 500, rows: 200 };
    expect(parseGridSize(maximum, VIEWPORT_GRID_LIMITS)).toEqual({ ok: true, value: maximum });
    expect(parseGridSize({ ...maximum, cols: 501 }, VIEWPORT_GRID_LIMITS)).toEqual({
      ok: false,
      error: { kind: "outOfRange", axis: "cols", min: 2, max: 500 },
    });
    expect(parseGridSize({ ...maximum, rows: 201 }, VIEWPORT_GRID_LIMITS)).toEqual({
      ok: false,
      error: { kind: "outOfRange", axis: "rows", min: 1, max: 200 },
    });
  });
});

describe("the size a replay ends at", () => {
  test("is its last resize's, after any output, else the size it opens at", () => {
    const opens = { cols: 80, rows: 24 };
    const output: { readonly kind: "output" } = { kind: "output" };
    expect(replayEndSize({ size: opens, steps: [] })).toEqual(opens);
    expect(replayEndSize({ size: opens, steps: [output] })).toEqual(opens);
    expect(
      replayEndSize({
        size: opens,
        steps: [
          { kind: "resize", size: { cols: 120, rows: 40 } },
          output,
          { kind: "resize", size: { cols: 100, rows: 30 } },
          output,
        ],
      }),
    ).toEqual({ cols: 100, rows: 30 });
  });
});
