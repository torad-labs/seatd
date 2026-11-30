import { describe, expect, test } from "bun:test";
import { createSeatRecoveryRepositoryMemory } from "#features/daemon/seat-recovery.repository.memory.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDrainedSeatsResume } from "./drained-seats.ts";

const PAST_RETRY_CADENCE_MS = 60_000;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
  }
  return parsed.value;
}

describe("createDrainedSeatsResume", () => {
  test("clears seats skipped with 'no session of its own is recorded' instead of looping every 30s", async () => {
    const clock = createManualClock();
    const logger = createMemoryLogger();
    const recovery = createSeatRecoveryRepositoryMemory();
    const episodes = createEpisodeRepositoryMemory();
    const seat = seatNamed("builder-a");
    recovery.enqueue([seat]);
    let resumeCalls = 0;

    const resume = createDrainedSeatsResume({
      setting: "on",
      episodes,
      recovery,
      clock,
      logger,
      isReady: (): boolean => true,
      newAttempt: (): string => "attempt-1",
      cleanupRecoveryScopes: (): Promise<boolean> => Promise.resolve(false),
      cancelLaunched: (): Promise<void> => Promise.resolve(),
      declarations: {
        resumeAfterDrain: (seats: readonly SeatName[]) => {
          resumeCalls += 1;
          return Promise.resolve({
            resumed: [],
            skipped: seats.map((each) => ({ seat: each, reason: "no session of its own is recorded" })),
            failed: [],
          });
        },
      },
    });

    await resume.pending?.();
    expect(resumeCalls).toBe(1);
    expect(recovery.list()).toEqual([]);

    // Advancing past the 30s retry cadence does not loop.
    clock.advance(PAST_RETRY_CADENCE_MS);
    await Promise.resolve();
    expect(resumeCalls).toBe(1);
    resume.stop?.();
  });
});
