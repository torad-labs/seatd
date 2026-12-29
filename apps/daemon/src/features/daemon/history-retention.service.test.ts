import { expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createHistoryRetention, HISTORY_KEPT_MS } from "./history-retention.service.ts";

const HOUR_MS = 3_600_000;
const STEP_MS = 1000;
/** More old records than one step deletes, and fewer than two. */
const LONG_BACKLOG = 700;

/** A history of records by the time each was over. */
function historyOf(records: number[]): {
  readonly records: number[];
  prune(overBy: number, limit: number): number;
} {
  return {
    records,
    prune: (overBy: number, limit: number): number => {
      const old = records.filter((at) => at <= overBy).slice(0, limit);
      records.splice(0, records.length, ...records.filter((at) => !old.includes(at)));
      return old.length;
    },
  };
}

test("records go once they are thirty days old, while the daemon serves and until it stops", () => {
  const start = HISTORY_KEPT_MS + HOUR_MS;
  const clock = createManualClock(start);
  const history = historyOf([1, HOUR_MS + HOUR_MS / 2]);
  let isReady = false;
  const retention = createHistoryRetention({
    stores: [{ name: "journal", prune: history.prune }],
    clock,
    logger: createMemoryLogger(),
    isReady: () => isReady,
  });
  retention.arm();
  clock.advance(STEP_MS);
  expect(history.records).toHaveLength(2);

  isReady = true;
  clock.advance(STEP_MS);
  expect(history.records).toEqual([HOUR_MS + HOUR_MS / 2]);
  clock.advance(HOUR_MS);
  expect(history.records).toEqual([]);

  history.records.push(1);
  retention.stop();
  clock.advance(HOUR_MS);
  expect(history.records).toEqual([1]);
  expect(clock.pendingTimers).toBe(0);
});

test("a long backlog goes a step a second, and a store that fails is logged and holds up no other", () => {
  const clock = createManualClock(HISTORY_KEPT_MS + LONG_BACKLOG);
  const logger = createMemoryLogger();
  const history = historyOf(Array.from({ length: LONG_BACKLOG }, (_, index) => index));
  const retention = createHistoryRetention({
    stores: [
      {
        name: "journal",
        prune: (): number => {
          throw new Error("the disk is busy");
        },
      },
      { name: "outbox", prune: history.prune },
    ],
    clock,
    logger,
    isReady: () => true,
  });
  retention.arm();
  clock.advance(STEP_MS);
  expect(history.records.length).toBeGreaterThan(0);
  expect(history.records.length).toBeLessThan(LONG_BACKLOG);
  clock.advance(STEP_MS);
  expect(history.records).toEqual([]);
  expect(logger.lines().at(0)?.fields).toMatchObject({ store: "journal" });
  retention.stop();
});
