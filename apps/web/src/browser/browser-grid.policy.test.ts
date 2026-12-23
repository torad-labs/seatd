import { expect, test } from "bun:test";
import { fitBrowserViewport } from "./browser-grid.policy.ts";

test("browser viewport axes clamp independently and fitting twice cannot move the grid", () => {
  const columns = [
    { raw: 0, expected: 2 },
    { raw: 80.75, expected: 80 },
    { raw: Number.NaN, expected: 2 },
    { raw: Number.POSITIVE_INFINITY, expected: 2 },
    { raw: 501, expected: 500 },
  ];
  const heights = [
    { raw: -1, expected: 1 },
    { raw: 24.5, expected: 24 },
    { raw: Number.POSITIVE_INFINITY, expected: 1 },
    { raw: Number.NaN, expected: 1 },
    { raw: 201, expected: 200 },
  ];
  for (const col of columns) {
    for (const row of heights) {
      const actual = fitBrowserViewport({ cols: col.raw, rows: row.raw });
      expect(actual).toEqual({ cols: col.expected, rows: row.expected });
      expect(fitBrowserViewport(actual)).toEqual(actual);
    }
  }
});
