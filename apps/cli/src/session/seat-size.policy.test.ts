import { describe, expect, test } from "bun:test";
import { CANONICAL_TIER, fitToTier, fittedNotice, VIEWPORT_TIER } from "./seat-size.policy.ts";

describe("fitToTier", () => {
  test("viewports clamp each axis while the wider canonical grid gives up rows to its cell cap", () => {
    const window = { cols: 999, rows: 400 };
    const viewport = fitToTier(window, VIEWPORT_TIER);
    expect(viewport).toEqual({ cols: 500, rows: 200 });
    expect(fitToTier(viewport, VIEWPORT_TIER)).toEqual(viewport);
    expect(fitToTier({ cols: 80, rows: 0 }, VIEWPORT_TIER)).toEqual({ cols: 80, rows: 1 });

    const fitted = fitToTier(window, CANONICAL_TIER);
    expect(fitted).toEqual({ cols: 999, rows: 200 });
    expect(fitToTier({ cols: 1200, rows: 600 }, CANONICAL_TIER)).toEqual({ cols: 1000, rows: 200 });
    expect(fittedNotice({ window, fitted, tier: CANONICAL_TIER })).toBe(
      "attach: the window is 999x400, and a seat's grid is 2x1 to 1000x500 with at most 200,000 cells, so the seat is drawn at 999x200",
    );
  });
});
