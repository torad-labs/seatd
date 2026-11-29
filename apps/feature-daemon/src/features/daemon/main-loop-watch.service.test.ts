import { expect, test } from "bun:test";
import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import { createMemoryLogger, type MemoryLogLine } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createDaemonServerMemory } from "./daemon-server.memory.ts";
import { createMainLoopWatch, type MainLoopWatch } from "./main-loop-watch.service.ts";

/*
 * The watch on the main loop (19-contracts.md, section 10.1). The clock is the edge: `hold` stands for the loop
 * being held, by work that does not yield or a stopped process, as time passes that no timer saw.
 */

const TICK_MS = 500;
const HELD_MS = 8000;
const SHORT_HOLD_MS = 4000;
const WATCHDOG_LIMIT_MS = 40_000;
const ON_TIME_MS = 30_000;

interface Rig {
  readonly watch: MainLoopWatch;
  readonly server: ReturnType<typeof createDaemonServerMemory>;
  warnings(): readonly MemoryLogLine[];
  /** Time passes while the loop is held, and then it runs its timers again. */
  hold(ms: number): void;
  run(ms: number): void;
}

function rigOf(watchdogLimitMs: number | undefined): Rig {
  const manual = createManualClock();
  const held = { ms: 0 };
  const clock: Clock = {
    now: () => manual.now() + held.ms,
    monotonicMs: () => manual.monotonicMs() + held.ms,
    setTimer: (ms: number, run: () => void): TimerId => manual.setTimer(ms, run),
    clearTimer: (id: TimerId): void => manual.clearTimer(id),
    defer: (run: () => void): void => manual.defer(run),
  };
  const logger = createMemoryLogger();
  const server = createDaemonServerMemory();
  const notifier = createHostServiceMemory({ isManaged: true, watchdogLimitMs });
  const watch = createMainLoopWatch({ clock, logger, server, notifier });
  return {
    watch,
    server,
    warnings: () => logger.lines().filter((line) => line.level === "warn"),
    hold: (ms: number): void => {
      held.ms += ms;
      manual.advance(TICK_MS);
    },
    run: (ms: number): void => manual.advance(ms),
  };
}

test("a loop held for 8 s writes one warning once it runs again: how late, its verbs, and its share of the watchdog", () => {
  const rig = rigOf(WATCHDOG_LIMIT_MS);
  rig.watch.start();
  rig.server.beginVerb("waitFor");
  rig.run(TICK_MS);
  rig.hold(HELD_MS);
  rig.run(TICK_MS);
  expect(rig.warnings().map((line) => line.fields)).toEqual([
    { lateMs: HELD_MS, verbs: { waitFor: 1 }, watchdogLimitMs: WATCHDOG_LIMIT_MS, watchdogShare: 0.2 },
  ]);
  expect(rig.warnings()[0]?.message).toBe(
    "the daemon's main loop ran 8 s late; it was answering waitFor (1); the watchdog's limit is 40 s, and this used 20% of it",
  );
});

test("a verb that held the loop and finished before it ran again is named", () => {
  const rig = rigOf(WATCHDOG_LIMIT_MS);
  rig.watch.start();
  rig.run(TICK_MS);
  const finish = rig.server.beginVerb("list");
  finish();
  rig.hold(HELD_MS);
  expect(rig.warnings().map((line) => line.fields?.verbs)).toEqual([{ list: 1 }]);
});

test("without a watchdog the warning says none is armed", () => {
  const rig = rigOf(undefined);
  rig.watch.start();
  rig.hold(HELD_MS);
  expect(rig.warnings().map((line) => line.message)).toEqual([
    "the daemon's main loop ran 8 s late; it was answering no request; no watchdog is armed",
  ]);
});

test("a loop that runs on time, or late by less than 5 s, writes nothing", () => {
  const rig = rigOf(WATCHDOG_LIMIT_MS);
  rig.watch.start();
  rig.run(ON_TIME_MS);
  rig.hold(SHORT_HOLD_MS);
  rig.run(ON_TIME_MS);
  expect(rig.warnings()).toEqual([]);
});

test("a loop held twice writes two warnings", () => {
  const rig = rigOf(WATCHDOG_LIMIT_MS);
  rig.watch.start();
  rig.hold(HELD_MS);
  rig.run(ON_TIME_MS);
  rig.hold(HELD_MS);
  rig.run(ON_TIME_MS);
  expect(rig.warnings().map((line) => line.fields?.lateMs)).toEqual([HELD_MS, HELD_MS]);
});

test("a stopped watch writes nothing however long the loop is held", () => {
  const rig = rigOf(WATCHDOG_LIMIT_MS);
  rig.watch.start();
  rig.watch.stop();
  rig.hold(HELD_MS);
  rig.run(ON_TIME_MS);
  expect(rig.warnings()).toEqual([]);
});
