import { describe, expect, test } from "bun:test";
import { parseGridSize, type RawGridSize, replayEndSize, VIEWPORT_GRID_LIMITS } from "./grid-size.ts";

// The geometry validator, from legacy screen/Geometry.kt:113-185.
const canonicalRows: readonly {
  readonly name: string;
  readonly raw: RawGridSize;
  readonly expected: unknown;
}[] = [
  {
    name: "the birth grid",
    raw: { cols: 80, rows: 24 },
    expected: { ok: true, value: { cols: 80, rows: 24 } },
  },
  {
    name: "the smallest grid",
    raw: { cols: 2, rows: 1 },
    expected: { ok: true, value: { cols: 2, rows: 1 } },
  },
  {
    name: "a one-column grid",
    raw: { cols: 1, rows: 24 },
    expected: { ok: false, error: { kind: "outOfRange", axis: "cols", min: 2, max: 1000 } },
  },
  {
    name: "zero rows",
    raw: { cols: 80, rows: 0 },
    expected: { ok: false, error: { kind: "outOfRange", axis: "rows", min: 1, max: 500 } },
  },
  {
    name: "too many columns",
    raw: { cols: 1001, rows: 1 },
    expected: { ok: false, error: { kind: "outOfRange", axis: "cols", min: 2, max: 1000 } },
  },
  {
    name: "each axis in range but too many cells",
    raw: { cols: 1000, rows: 201 },
    expected: { ok: false, error: { kind: "tooManyCells", maxCells: 200_000 } },
  },
  {
    name: "exactly the cell cap",
    raw: { cols: 1000, rows: 200 },
    expected: { ok: true, value: { cols: 1000, rows: 200 } },
  },
  {
    name: "a string",
    raw: { cols: "80", rows: 24 },
    expected: { ok: false, error: { kind: "notANumber", axis: "cols" } },
  },
  {
    name: "a missing axis",
    raw: { cols: 80, rows: undefined },
    expected: { ok: false, error: { kind: "notANumber", axis: "rows" } },
  },
  {
    name: "NaN",
    raw: { cols: Number.NaN, rows: 24 },
    expected: { ok: false, error: { kind: "notFinite", axis: "cols" } },
  },
  {
    name: "infinity",
    raw: { cols: 80, rows: Number.POSITIVE_INFINITY },
    expected: { ok: false, error: { kind: "notFinite", axis: "rows" } },
  },
  {
    name: "a fraction",
    raw: { cols: 80.5, rows: 24 },
    expected: { ok: false, error: { kind: "notWhole", axis: "cols" } },
  },
];

describe("grid size", () => {
  for (const row of canonicalRows) {
    test(`canonical tier: ${row.name}`, () => {
      expect<unknown>(parseGridSize(row.raw)).toEqual(row.expected);
    });
  }

  test("the viewport tier caps columns lower", () => {
    expect(parseGridSize({ cols: 501, rows: 24 }, VIEWPORT_GRID_LIMITS)).toEqual({
      ok: false,
      error: { kind: "outOfRange", axis: "cols", min: 2, max: 500 },
    });
  });

  test("the viewport tier caps rows lower", () => {
    expect(parseGridSize({ cols: 500, rows: 201 }, VIEWPORT_GRID_LIMITS)).toEqual({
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
