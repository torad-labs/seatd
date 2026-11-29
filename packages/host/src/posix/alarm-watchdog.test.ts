import { describe, expect, test } from "bun:test";
import { alarmSecondsOf, createAlarmWatchdog } from "./alarm-watchdog.ts";

/* What the watchdog asks the kernel for, over a recorded alarm; alarm-watchdog.integration.test.ts asks the kernel. */

const MINUTE_MS = 60_000;
const MINUTE_S = 60;
const PAST_A_MINUTE_MS = 60_001;
const NEXT_SECOND = 61;
const TENTH_OF_A_SECOND_MS = 100;
const MAX_ALARM_SECONDS = 100_000_000;
const LIMIT_MS = 2000;
const LIMIT_S = 2;

function recorded(limitMs: number): {
  readonly asked: number[];
  readonly watchdog: ReturnType<typeof createAlarmWatchdog>;
} {
  const asked: number[] = [];
  const watchdog = createAlarmWatchdog({
    alarm: (seconds: number): number => {
      asked.push(seconds);
      return 0;
    },
    limitMs,
  });
  return { asked, watchdog };
}

describe("the alarm watchdog, over a recorded alarm", () => {
  test("the limit is asked in whole seconds, rounded up, never under one or past what the kernel takes", () => {
    expect(alarmSecondsOf(MINUTE_MS)).toBe(MINUTE_S);
    expect(alarmSecondsOf(PAST_A_MINUTE_MS)).toBe(NEXT_SECOND);
    expect(alarmSecondsOf(TENTH_OF_A_SECOND_MS)).toBe(1);
    expect(alarmSecondsOf(0)).toBe(1);
    expect(alarmSecondsOf(Number.MAX_SAFE_INTEGER)).toBe(MAX_ALARM_SECONDS);
  });

  test("each beat asks again; a disarm cancels, and no beat after it asks for anything", () => {
    const { asked, watchdog } = recorded(LIMIT_MS);
    watchdog.beat();
    watchdog.beat();
    watchdog.disarm();
    watchdog.beat();
    expect(asked).toEqual([LIMIT_S, LIMIT_S, 0]);
  });

  test("nothing is asked until the first beat", () => {
    const { asked } = recorded(LIMIT_MS);
    expect(asked).toEqual([]);
  });
});
