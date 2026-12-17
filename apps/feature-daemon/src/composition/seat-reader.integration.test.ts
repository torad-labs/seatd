import { expect, test } from "@seatd/host/_seated-tests";
import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import { createSeatReader } from "#adapters/transcripts/seat-reader.adapter.ts";
import type { ReaderHandlers, SeatTable } from "#adapters/transcripts/seat-reader.types.ts";
import { launchSeatReader } from "#adapters/transcripts/seat-reader-launch.adapter.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { seatReaderLaunch } from "./own-build.ts";

/*
 * The daemon's seat reader's real edge: the daemon's own build started as the daemon starts it, reading the host over
 * the channel Bun gives a child. How the daemon orders its readers while a seat's files are slow, or never answer,
 * is shown in seat-reader.adapter.test.ts, where each read ends when the test says and no clock is the machine's.
 * Here nothing waits on a file or a time: each read is one the host answers at once.
 */

const TEST_MS = 30_000;
const SLEEP_S = "600";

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
