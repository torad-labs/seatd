import { expect, test } from "bun:test";
import { fitBrowserViewport } from "./browser-grid.policy.ts";

test.each([
  { size: { cols: 80, rows: 24 }, expected: { cols: 80, rows: 24 } },
  { size: { cols: 800, rows: 500 }, expected: { cols: 500, rows: 200 } },
  { size: { cols: 0, rows: -1 }, expected: { cols: 2, rows: 1 } },
  { size: { cols: 80.75, rows: 24.5 }, expected: { cols: 80, rows: 24 } },
  { size: { cols: Number.NaN, rows: Number.POSITIVE_INFINITY }, expected: { cols: 2, rows: 1 } },
])("browser grid $size fits the finite integer viewport tier", ({ size, expected }) => {
  expect(fitBrowserViewport(size)).toEqual(expected);
});
