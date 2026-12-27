import { describe, expect, test } from "bun:test";
import {
  type GridAxis,
  type GridSizeFailure,
  parseGridSize,
  replayEndSize,
  VIEWPORT_GRID_LIMITS,
} from "./grid-size.ts";

// The geometry validator, from legacy screen/Geometry.kt:113-185.
const MIN_COLS = 2;
const MAX_COLS = 1000;
const MAX_ROWS = 500;
const MAX_CELLS = 200_000;
const INVALID_AXES = [
  { value: "80", kind: "notANumber" },
  { value: undefined, kind: "notANumber" },
  { value: Number.NaN, kind: "notFinite" },
  { value: Number.POSITIVE_INFINITY, kind: "notFinite" },
  { value: 80.5, kind: "notWhole" },
  { value: -1.5, kind: "notWhole" },
] as const;

interface Refused {
  readonly ok: false;
  readonly error: GridSizeFailure;
}

function outOfRange(axis: GridAxis, min: number, max: number): Refused {
  return { ok: false, error: { kind: "outOfRange", axis, min, max } };
}

test("a grid needs whole finite axes inside its tier's range, and each width fits until rows or cells run out", () => {
  for (const axis of ["cols", "rows"] as const) {
    for (const { value, kind } of INVALID_AXES) {
      const label = `${axis} ${value} is ${kind}`;
      const raw = { cols: 80, rows: 24, [axis]: value };
      const refused = { ok: false, error: { kind, axis } } as const;
      expect(parseGridSize(raw), label).toEqual(refused);
      expect(parseGridSize(raw, VIEWPORT_GRID_LIMITS), label).toEqual(refused);
    }
  }
  for (const fits of [
    { cols: 80, rows: 24 },
    { cols: MIN_COLS, rows: 1 },
  ]) {
    expect(parseGridSize(fits), JSON.stringify(fits)).toEqual({ ok: true, value: fits });
    expect(parseGridSize(fits, VIEWPORT_GRID_LIMITS), JSON.stringify(fits)).toEqual({
      ok: true,
      value: fits,
    });
  }
  expect(parseGridSize({ cols: 1, rows: 1 })).toEqual(outOfRange("cols", MIN_COLS, MAX_COLS));
  expect(parseGridSize({ cols: MIN_COLS, rows: 0 })).toEqual(outOfRange("rows", 1, MAX_ROWS));
  for (let cols = MIN_COLS; cols <= MAX_COLS; cols += 1) {
    const label = `${cols} columns`;
    const rows = Math.min(MAX_ROWS, Math.floor(MAX_CELLS / cols));
    let refused: Refused = { ok: false, error: { kind: "tooManyCells", maxCells: MAX_CELLS } };
    if (rows === MAX_ROWS) {
      refused = outOfRange("rows", 1, MAX_ROWS);
    }
    expect(parseGridSize({ cols, rows }), label).toEqual({ ok: true, value: { cols, rows } });
    expect(parseGridSize({ cols, rows: rows + 1 }), label).toEqual(refused);
  }
  expect(parseGridSize({ cols: MAX_COLS + 1, rows: 1 })).toEqual(outOfRange("cols", MIN_COLS, MAX_COLS));

  const viewport = { cols: 500, rows: 200 };
  expect(parseGridSize(viewport, VIEWPORT_GRID_LIMITS)).toEqual({ ok: true, value: viewport });
  expect(parseGridSize({ ...viewport, cols: 501 }, VIEWPORT_GRID_LIMITS)).toEqual(
    outOfRange("cols", MIN_COLS, viewport.cols),
  );
  expect(parseGridSize({ ...viewport, rows: 201 }, VIEWPORT_GRID_LIMITS)).toEqual(
    outOfRange("rows", 1, viewport.rows),
  );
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
