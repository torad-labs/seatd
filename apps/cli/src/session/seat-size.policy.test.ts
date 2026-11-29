import { describe, expect, test } from "bun:test";
import { CANONICAL_TIER, fitToTier, fittedNotice, VIEWPORT_TIER } from "./seat-size.policy.ts";

describe("fitToTier", () => {
  test("a window inside the tier is the size the seat is drawn at", () => {
    const window = { cols: 120, rows: 40 };
    expect(fitToTier(window, VIEWPORT_TIER)).toBe(window);
  });

  test("each axis is brought into the tier's range on its own", () => {
    expect(fitToTier({ cols: 1, rows: 24 }, VIEWPORT_TIER)).toEqual({ cols: 2, rows: 24 });
    expect(fitToTier({ cols: 80, rows: 0 }, VIEWPORT_TIER)).toEqual({ cols: 80, rows: 1 });
    expect(fitToTier({ cols: 600, rows: 60 }, VIEWPORT_TIER)).toEqual({ cols: 500, rows: 60 });
    expect(fitToTier({ cols: 1200, rows: 600 }, CANONICAL_TIER)).toEqual({ cols: 1000, rows: 200 });
  });

  test("past the cell cap the rows give ground and the columns keep the window's width", () => {
    expect(fitToTier({ cols: 450, rows: 250 }, VIEWPORT_TIER)).toEqual({ cols: 450, rows: 200 });
    expect(fitToTier({ cols: 500, rows: 200 }, VIEWPORT_TIER)).toEqual({ cols: 500, rows: 200 });
    expect(fitToTier({ cols: 999, rows: 400 }, CANONICAL_TIER)).toEqual({ cols: 999, rows: 200 });
  });
});

describe("fittedNotice", () => {
  test("names the window, the tier's bounds and the size the seat is drawn at", () => {
    expect(
      fittedNotice({ window: { cols: 600, rows: 60 }, fitted: { cols: 500, rows: 60 }, tier: VIEWPORT_TIER }),
    ).toBe(
      "attach: the window is 600x60, and a viewport is 2x1 to 500x200 with at most 100,000 cells, so the seat is drawn at 500x60",
    );
  });
});
