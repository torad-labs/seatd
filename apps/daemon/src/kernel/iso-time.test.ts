import { expect, test } from "bun:test";
import { isoTimeOf } from "./iso-time.ts";

const NOVEMBER_19_2025 = 1_763_589_845_120;
const NOVEMBER_19_2026 = 1_795_125_845_007;
const LEAP_DAY_2000 = 951_782_400_000;
const FEBRUARY_28_2100_LAST_MS = 4_107_542_399_999;
const MARCH_1_2100 = 4_107_542_400_000;
const DECEMBER_31_2026_LAST_MS = 1_798_761_599_999;
const FRACTION_MS = 0.9;

test("fractional milliseconds never round up, even across leap, century and year boundaries", () => {
  const moments = [
    [0, "1970-01-01T00:00:00.000Z"],
    [1, "1970-01-01T00:00:00.001Z"],
    [NOVEMBER_19_2025, "2025-11-19T22:04:05.120Z"],
    [NOVEMBER_19_2026, "2026-11-19T22:04:05.007Z"],
    [LEAP_DAY_2000, "2000-02-29T00:00:00.000Z"],
    [FEBRUARY_28_2100_LAST_MS, "2100-02-28T23:59:59.999Z"],
    [MARCH_1_2100, "2100-03-01T00:00:00.000Z"],
    [DECEMBER_31_2026_LAST_MS, "2026-12-31T23:59:59.999Z"],
  ] as const;
  for (const [ms, expected] of moments) {
    expect(isoTimeOf(ms)).toBe(expected);
    expect(isoTimeOf(ms + FRACTION_MS)).toBe(expected);
  }
});
