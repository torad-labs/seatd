import { expect, test } from "@seatd/host/_seated-tests";
import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import { createSeatReader } from "#adapters/transcripts/seat-reader.adapter.ts";
import type { ReaderAnswer, ReaderHandlers, SeatTable } from "#adapters/transcripts/seat-reader.types.ts";
import { launchSeatReader } from "#adapters/transcripts/seat-reader-launch.adapter.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { seatReaderLaunch } from "./own-build.ts";

/*
 * The daemon's seat reader's real edge: the daemon's own build started as the daemon starts it, reading the host over
 * the channel Bun gives a child. How the daemon orders its readers while a seat's files are slow, or never answer,
 * is shown in seat-reader.adapter.test.ts, where each read ends when the test says and no clock is the machine's, and
 * how it times each read in seat-reader-timing.adapter.test.ts. Here nothing waits on a file or a time: each read is
 * one the host answers at once.
 */

const TEST_MS = 30_000;
const SLEEP_S = "600";
/** The orders of the one read the real reader is sent. */
const ORDERS = 2;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

test(
  "the daemon's own build, started as the daemon starts it, answers a seat's processes and a seat's transcript",
  async () => {
    const sleeper = Bun.spawn(["sleep", SLEEP_S]);
    const launch = seatReaderLaunch([]);
    const table: SeatTable = { seats: {}, seatProcesses: [], layouts: {} };
    const reader = createSeatReader({
      start: (handlers: ReaderHandlers) => launchSeatReader(launch, handlers),
      clock: createSystemClock(),
      homeDir: "/nonexistent-seatd-reader-home",
      logger: createMemoryLogger(),
      tableOf: () => table,
      recordRunningSession: (): void => undefined,
    });
    try {
      const processes = await reader.processes(seatNamed("fast"), {
        owner: { pid: sleeper.pid },
        isFresh: false,
      });
      expect(processes?.kind).toBe("known");
      const transcript = await reader.transcript(seatNamed("none"), { hasAssistant: false });
      expect(transcript).toBeDefined();
    } finally {
      await reader.close();
      sleeper.kill("SIGKILL");
    }
  },
  TEST_MS,
);

test(
  "the real reader tells each order's own time by its own clock, never more than the round trip measured here",
  async () => {
    const sleeper = Bun.spawn(["sleep", SLEEP_S]);
    const answers: ReaderAnswer[] = [];
    const ready = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const child = launchSeatReader(seatReaderLaunch([]), {
      onAnswer: (answer: ReaderAnswer): void => {
        answers.push(answer);
        if (answer.kind === "ready") {
          ready.resolve();
        }
        if (answers.filter((each) => each.kind === "processes").length === ORDERS) {
          answered.resolve();
        }
      },
      onExit: (): void => undefined,
    });
    try {
      child.send({ kind: "start", homeDir: "/nonexistent-seatd-reader-home" });
      await ready.promise;
      const order = {
        kind: "processes",
        seat: seatNamed("fast"),
        owner: { pid: sleeper.pid },
        isFresh: false,
      } as const;
      const askedAt = performance.now();
      child.send({ kind: "read", table: undefined, orders: [order, order] });
      await answered.promise;
      const roundTripMs = performance.now() - askedAt;
      const told = answers.flatMap((answer) => {
        if (answer.kind === "processes") {
          return [answer.tookMs];
        }
        return [];
      });
      expect(told).toHaveLength(ORDERS);
      // Each read took time, which the clock the reader times it by shows in a fraction of a millisecond, and no more
      // than the round trip: a reader whose clock stands still tells every read took none.
      for (const tookMs of told) {
        expect(tookMs).toBeGreaterThan(0);
        expect(tookMs).toBeLessThanOrEqual(roundTripMs);
      }
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      sleeper.kill("SIGKILL");
    }
  },
  TEST_MS,
);
