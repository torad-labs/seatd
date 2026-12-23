import { describe, expect, test } from "bun:test";
import { alarmSecondsOf, createAlarmWatchdog } from "./alarm-watchdog.ts";

/* The kernel tests cover rearming and disarm. Here we pin the initial state and alarm(2)'s limits. */

const MINUTE_MS = 60_000;
const MINUTE_S = 60;
const PAST_A_MINUTE_MS = 60_001;
const NEXT_SECOND = 61;
const TENTH_OF_A_SECOND_MS = 100;
const MAX_ALARM_SECONDS = 100_000_000;

describe("the alarm watchdog", () => {
  test("the limit is asked in whole seconds, rounded up, never under one or past what the kernel takes", () => {
    expect(alarmSecondsOf(MINUTE_MS)).toBe(MINUTE_S);
    expect(alarmSecondsOf(TENTH_OF_A_SECOND_MS)).toBe(1);
    expect(alarmSecondsOf(0)).toBe(1);
    expect(alarmSecondsOf(Number.MAX_SAFE_INTEGER)).toBe(MAX_ALARM_SECONDS);
  });

  test("only a running watchdog can arm the alarm, even after a late beat", () => {
    let pending = 0;
    const watchdog = createAlarmWatchdog({
      limitMs: PAST_A_MINUTE_MS,
      alarm(seconds: number): number {
        const previous = pending;
        pending = seconds;
        return previous;
      },
    });
    expect(pending).toBe(0);
    watchdog.beat();
    expect(pending).toBe(NEXT_SECOND);
    watchdog.disarm();
    watchdog.beat();
    expect(pending).toBe(0);
  });
});
