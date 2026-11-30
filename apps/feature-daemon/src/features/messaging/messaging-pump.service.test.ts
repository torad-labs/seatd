import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createMessagingPump } from "./messaging-pump.service.ts";

const INTERVAL_MS = 1000;
const FIVE_INTERVALS_MS = 5000;
const FIRST_BACKOFF_MS = 2000;
const SETTLE_TURNS = 20;

async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

describe("messaging pump non-overlapping scheduling", () => {
  test("never overlaps a slow pump cycle and arms the next 1s timer only after pump() settles", async () => {
    const clock = createManualClock({ startMs: 0 });
    const logger = createMemoryLogger();
    let calls = 0;
    let releaseFirst: () => void = () => undefined;
    const pump = createMessagingPump({
      clock,
      logger,
      isReady: (): boolean => true,
      messaging: {
        pump: (): Promise<void> => {
          calls += 1;
          if (calls === 1) {
            return new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return Promise.resolve();
        },
      },
    });

    pump.arm();
    clock.advance(INTERVAL_MS);
    expect(calls).toBe(1);

    // Several intervals pass while the first cycle is still running: no second cycle starts.
    clock.advance(FIVE_INTERVALS_MS);
    await flushMicrotasks();
    expect(calls).toBe(1);

    releaseFirst();
    await flushMicrotasks();
    // Next timer is armed in finally for 1s after the first cycle settled.
    clock.advance(INTERVAL_MS - 1);
    expect(calls).toBe(1);
    clock.advance(1);
    expect(calls).toBe(2);

    pump.stop();
    await pump.settled();
  });
});

describe("messaging pump backoff and teardown", () => {
  test("applies exponential backoff computed after a failing cycle settles and stops cleanly mid-flight", async () => {
    const clock = createManualClock({ startMs: 0 });
    const logger = createMemoryLogger();
    let calls = 0;
    let releaseSecond: () => void = () => undefined;
    const pump = createMessagingPump({
      clock,
      logger,
      isReady: (): boolean => true,
      messaging: {
        pump: (): Promise<void> => {
          calls += 1;
          if (calls === 1) {
            return Promise.reject(new Error("store busy"));
          }
          return new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
        },
      },
    });

    pump.arm();
    clock.advance(INTERVAL_MS);
    await flushMicrotasks();
    expect(calls).toBe(1);

    // First failure doubles delay to 2s, not 1s.
    clock.advance(INTERVAL_MS);
    expect(calls).toBe(1);
    clock.advance(FIRST_BACKOFF_MS - INTERVAL_MS);
    expect(calls).toBe(2);

    pump.stop();
    let isSettled = false;
    const waiting = pump.settled().then(() => {
      isSettled = true;
    });
    await flushMicrotasks();
    expect(isSettled).toBe(false);

    releaseSecond();
    await waiting;
    expect(isSettled).toBe(true);
    clock.advance(FIVE_INTERVALS_MS);
    expect(calls).toBe(2);
  });
});
