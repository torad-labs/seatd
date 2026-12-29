import { expect, test } from "bun:test";
import { parseOwnedCron } from "./acp-owned-cron.policy.ts";
import { createOwnedSchedules, type OwnedSchedule } from "./acp-owned-schedules.service.ts";
import type { OwnedScheduleClock } from "./acp-session-deps.types.ts";

const FIRST_DELAY_MS = 100;
const SECOND_DELAY_MS = 200;
const TWO_RUNS = 2;
const START = Date.parse("2026-12-02T10:00:00");
const ONE_MINUTE_MS = 60_000;

function clockAtStart(): OwnedScheduleClock & { advanceTo(at: number): void } {
  let now = START;
  const pending = new Map<() => void, number>();
  return {
    now: () => now,
    armAt: (at: number, wake: () => void): (() => void) => {
      pending.set(wake, at);
      return (): void => {
        pending.delete(wake);
      };
    },
    advanceTo: (at: number): void => {
      now = at;
      for (const [wake, due] of pending) {
        if (at >= due) {
          pending.delete(wake);
          wake();
        }
      }
    },
  };
}

test("stopping one owned timer prevents its wakeup and leaves the other timer armed", () => {
  const clock = clockAtStart();
  const fired: string[] = [];
  const schedules = createOwnedSchedules(clock, {
    onFire: (task: OwnedSchedule): void => {
      fired.push(task.id);
    },
    onExpire: (): void => undefined,
  });
  schedules.arm({
    id: "alpha",
    prompt: "A",
    description: "alpha",
    timing: { kind: "timer", delayMs: FIRST_DELAY_MS },
  });
  schedules.arm({
    id: "beta",
    prompt: "B",
    description: "beta",
    timing: { kind: "timer", delayMs: SECOND_DELAY_MS },
  });
  expect(schedules.stop("alpha")).toBe(true);
  expect(schedules.stop("alpha")).toBe(false);
  expect(schedules.active().map((task) => task.id)).toEqual(["beta"]);
  clock.advanceTo(START + FIRST_DELAY_MS);
  expect(fired).toEqual([]);
  clock.advanceTo(START + SECOND_DELAY_MS);
  expect(fired).toEqual(["beta"]);
  expect(schedules.active()).toEqual([]);
});

test("a finite recurring job fires on its own clock, then ends once", () => {
  const clock = clockAtStart();
  const fired: string[] = [];
  const ended: string[] = [];
  const schedules = createOwnedSchedules(clock, {
    onFire: (task: OwnedSchedule): void => {
      fired.push(task.id);
    },
    onExpire: (task: OwnedSchedule): void => {
      ended.push(task.id);
    },
  });
  const cron = parseOwnedCron("* * * * *");
  if (cron === undefined) {
    throw new Error("valid cron was rejected");
  }
  schedules.arm({
    id: "cron",
    prompt: "Report",
    description: "cron",
    timing: { kind: "cron", cron, maxIterations: TWO_RUNS },
  });
  clock.advanceTo(START + ONE_MINUTE_MS);
  expect(schedules.active().map((task) => task.id)).toEqual(["cron"]);
  clock.advanceTo(START + TWO_RUNS * ONE_MINUTE_MS);
  expect(fired).toEqual(["cron", "cron"]);
  expect(ended).toEqual(["cron"]);
  expect(schedules.active()).toEqual([]);
});

test("closing the owner cancels all outstanding wakes", () => {
  const clock = clockAtStart();
  const fired: string[] = [];
  const schedules = createOwnedSchedules(clock, {
    onFire: (task: OwnedSchedule): void => {
      fired.push(task.id);
    },
    onExpire: (): void => undefined,
  });
  schedules.arm({
    id: "alpha",
    prompt: "A",
    description: "alpha",
    timing: { kind: "timer", delayMs: FIRST_DELAY_MS },
  });
  schedules.close();
  clock.advanceTo(START + SECOND_DELAY_MS);
  expect(fired).toEqual([]);
  expect(schedules.stop("alpha")).toBe(false);
});
