import { expect, test } from "bun:test";
import { isoTimeOf } from "./iso-time.ts";

const NOVEMBER_19_2025 = 1_763_589_845_120;
const NOVEMBER_19_2026 = 1_795_125_845_007;
const LEAP_DAY_2000 = 951_782_400_000;
const FEBRUARY_28_2100_LAST_MS = 4_107_542_399_999;
const MARCH_1_2100 = 4_107_542_400_000;
const DECEMBER_31_2026_LAST_MS = 1_798_761_599_999;
const ONE_MS_AND_A_FRACTION = 1.9;

test("epoch milliseconds read as Date#toISOString writes them", () => {
  expect(isoTimeOf(0)).toBe("1970-01-01T00:00:00.000Z");
  expect(isoTimeOf(NOVEMBER_19_2025)).toBe("2025-11-19T22:04:05.120Z");
  expect(isoTimeOf(NOVEMBER_19_2026)).toBe("2026-11-19T22:04:05.007Z");
});

test("leap days and the turn of a year fall on their own dates", () => {
  expect(isoTimeOf(LEAP_DAY_2000)).toBe("2000-02-29T00:00:00.000Z");
  expect(isoTimeOf(FEBRUARY_28_2100_LAST_MS)).toBe("2100-02-28T23:59:59.999Z");
  expect(isoTimeOf(MARCH_1_2100)).toBe("2100-03-01T00:00:00.000Z");
  expect(isoTimeOf(DECEMBER_31_2026_LAST_MS)).toBe("2026-12-31T23:59:59.999Z");
});

test("a fraction of a millisecond is dropped", () => {
  expect(isoTimeOf(ONE_MS_AND_A_FRACTION)).toBe("1970-01-01T00:00:00.001Z");
});
