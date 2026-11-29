import { describe, expect, test } from "bun:test";
import { watchdogLimitOf } from "./watchdog-limit.ts";

/** What a watchdog of 60 s beats at: a third of it, in milliseconds. */
const BEAT_OF_60_S_WATCHDOG_MS = 20_000;
const LIMIT_OF_60_S_MS = 60_000;
/** The shortest beat, so that a tiny interval is never a spawn storm. */
const MIN_BEAT_MS = 100;
/** The longest delay a timer takes: 2^31-1 ms. */
const MAX_BEAT_MS = 2_147_483_647;
/** 1_000_100 us is 1000.1 ms, a third of which is 333.366, truncated. */
const TRUNCATED_BEAT_MS = 333;
const LIMIT_OF_1_000_100_US_MS = 1000.1;

describe("the watchdog's limit, from WATCHDOG_USEC", () => {
  test("none when the value is missing, blank, zero, negative or not whole microseconds", () => {
    for (const raw of [undefined, "", "   ", "0", "0000", "-5", "1.5", "10ms", "abc", "6e7"]) {
      expect(watchdogLimitOf(raw)).toBeUndefined();
    }
  });

  test("the limit is the value in milliseconds, blanks around it ignored", () => {
    expect(watchdogLimitOf("60000000")).toEqual({
      limitMs: LIMIT_OF_60_S_MS,
      intervalMs: BEAT_OF_60_S_WATCHDOG_MS,
    });
    expect(watchdogLimitOf("  60000000  ")?.limitMs).toBe(LIMIT_OF_60_S_MS);
    expect(watchdogLimitOf("1000100")?.limitMs).toBe(LIMIT_OF_1_000_100_US_MS);
  });

  test("the beat is a third of the limit, truncated, never under 100 ms or past the longest timer", () => {
    const beatOf = (raw: string): number | undefined => watchdogLimitOf(raw)?.intervalMs;
    expect(beatOf("60000000")).toBe(BEAT_OF_60_S_WATCHDOG_MS);
    expect(beatOf("1000100")).toBe(TRUNCATED_BEAT_MS);
    expect(beatOf("300000")).toBe(MIN_BEAT_MS);
    expect(beatOf("1")).toBe(MIN_BEAT_MS);
    expect(beatOf("10000000000000")).toBe(MAX_BEAT_MS);
  });
});
