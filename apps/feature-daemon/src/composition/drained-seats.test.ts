import { describe, expect, test } from "bun:test";
import { createSeatRecoveryRepositoryMemory } from "#features/daemon/seat-recovery.repository.memory.ts";
import { createDoneRepositoryMemory } from "#features/done/done.repository.memory.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDrainedSeatsResume } from "./drained-seats.ts";
import { hasRecordedDone } from "./seat-done.ts";

const PAST_RETRY_CADENCE_MS = 60_000;
const DRAINED_AT = 5000;
const STARTED_AT = 1000;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
  }
  return parsed.value;
}

/** One run of the seat, which a graceful drain stopped. */
function drainedRun(
  episodes: EpisodeRepository,
  seat: SeatName,
  startedAt: number,
): ReturnType<EpisodeRepository["open"]> {
  const id = episodes.open({
    seat,
    label: undefined,
    provider: "/bin/sh",
    pid: startedAt,
    scope: undefined,
    startedAt,
    labels: {},
  });
  episodes.stampTerminal(id, { reason: "daemonShutdown", at: DRAINED_AT, exit: undefined, cause: undefined });
  return id;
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
      hasRecordedDone: (): boolean => false,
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

/** Two drained seats: one whose newest run recorded its Done, and one whose earlier run did but its newest did not. */
function drainedWithDone(): {
  readonly episodes: EpisodeRepository;
  readonly results: ReturnType<typeof createDoneRepositoryMemory>;
  readonly finished: SeatName;
  readonly working: SeatName;
} {
  const episodes = createEpisodeRepositoryMemory();
  const results = createDoneRepositoryMemory();
  const finished = seatNamed("finished");
  const working = seatNamed("working");
  const finishedRun = drainedRun(episodes, finished, STARTED_AT);
  const earlierRun = drainedRun(episodes, working, STARTED_AT);
  drainedRun(episodes, working, STARTED_AT + 1);
  for (const [seat, episode] of [
    [finished, finishedRun],
    [working, earlierRun],
  ] as const) {
    results.record({ episode, seat, result: "done", doneAt: DRAINED_AT, workId: undefined });
  }
  return { episodes, results, finished, working };
}

test("a drained seat whose newest run recorded its Done is never restarted; one whose earlier run did is", async () => {
  const { episodes, results, finished, working } = drainedWithDone();
  const recovery = createSeatRecoveryRepositoryMemory();
  const asked: SeatName[] = [];
  const resume = createDrainedSeatsResume({
    setting: "on",
    episodes,
    recovery,
    clock: createManualClock(),
    logger: createMemoryLogger(),
    isReady: (): boolean => true,
    hasRecordedDone: (seat: SeatName): boolean => hasRecordedDone({ results, episodes }, seat),
    newAttempt: (): string => "attempt-1",
    cleanupRecoveryScopes: (): Promise<boolean> => Promise.resolve(false),
    cancelLaunched: (): Promise<void> => Promise.resolve(),
    declarations: {
      resumeAfterDrain: (seats: readonly SeatName[]) => {
        asked.push(...seats);
        return Promise.resolve({ resumed: [], skipped: [], failed: [] });
      },
    },
  });

  await resume({ since: DRAINED_AT, endedSince: undefined });

  expect(asked).toEqual([working]);
  expect(recovery.cancellationOf(finished)).toBeDefined();
  expect(recovery.list()).not.toContain(finished);
  resume.stop?.();
});
