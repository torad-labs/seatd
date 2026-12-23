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
  test("with a fixed top, cropping preserves heights; autoscaling ignores the peak that scrolled away", () => {
    const fixed = { cells: CELLS.all, top: FULL, look: UNICODE };
    const rise = sparkline(RISE, fixed);
    expect(rise).toBe("▁▃▅█");
    expect(sparkline(RISE, { ...fixed, top: FULL * 2 })).toBe("▁▂▃▅");
    expect(sparkline(RISE, { ...fixed, look: ASCII })).toBe("_-~#");

    const cropped = { ...fixed, cells: CELLS.last };
    const fallen = [...RISE, PERCENT.quarter, PERCENT.half];
    expect(sparkline(RISE, cropped)).toBe(rise.slice(-CELLS.last));
    expect(sparkline(fallen, cropped)).toBe("▃▅");
    expect(sparkline(fallen, { cells: CELLS.last, look: UNICODE })).toBe("▅█");
  });
});
