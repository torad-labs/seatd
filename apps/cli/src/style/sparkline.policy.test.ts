import { describe, expect, test } from "bun:test";
import type { Look } from "./look.policy.ts";
import { sparkline } from "./sparkline.policy.ts";

const UNICODE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const ASCII: Look = { isColor: false, isAscii: true, width: undefined, isLive: false };
/** A rise from nothing to a full CPU, in percent. */
const PERCENT = { quarter: 25, half: 50, full: 100 } as const;
const RISE = [0, PERCENT.quarter, PERCENT.half, PERCENT.full] as const;
const FULL: number = PERCENT.full;
const CELLS = { all: 8, last: 2 } as const;

describe("a sparkline", () => {
  test("draws each figure as high as it stands against the top, nothing as the lowest cell", () => {
    expect(sparkline(RISE, { cells: CELLS.all, top: FULL, look: UNICODE })).toBe("▁▃▅█");
    expect(sparkline(RISE, { cells: CELLS.all, top: FULL * 2, look: UNICODE })).toBe("▁▂▃▅");
  });

  test("without a top, stands each figure against the highest of those it draws", () => {
    expect(sparkline([PERCENT.quarter, PERCENT.half], { cells: CELLS.all, look: UNICODE })).toBe("▅█");
  });

  test("draws only the last figures that fit its cells, and in ASCII where the look asks for it", () => {
    expect(sparkline(RISE, { cells: CELLS.last, top: FULL, look: UNICODE })).toBe("▅█");
    expect(sparkline(RISE, { cells: CELLS.all, top: FULL, look: ASCII })).toBe("_-~#");
  });
});
