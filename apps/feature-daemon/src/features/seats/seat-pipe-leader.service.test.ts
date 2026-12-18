import { describe, expect, test } from "bun:test";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createPidControlMemory, type PidControlMemory } from "./pid-control.memory.ts";
import {
  isLeaderRunning,
  type LeaderObservationDeps,
  type LeaderWatch,
  signalLeader,
  watchOf,
} from "./seat-pipe-leader.service.ts";

/*
 * Whether a pipe seat's leader with no scope still runs, read as the process it was bound to: ended only once the
 * host says that life has gone, and kept, with a log, while the host will not say.
 */

const LEADER_PID = 4000;
const SCOPE_GRACE_MS = 1000;
const MICROTASK_TURNS = 10;

interface Leading {
  readonly deps: LeaderObservationDeps;
  readonly pids: PidControlMemory;
  readonly logger: MemoryLogger;
  watch(): LeaderWatch;
}

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

function leading(): Leading {
  const pids = createPidControlMemory();
  const logger = createMemoryLogger();
  const deps: LeaderObservationDeps = {
    clock: createManualClock(),
    logger,
    membership: createContainmentMembershipMemory(),
    pids,
    scopeGraceMs: SCOPE_GRACE_MS,
  };
  const leader = { seat: seatNamed("leader"), pid: LEADER_PID, scope: undefined, isSeenInScope: false };
  return { deps, pids, logger, watch: (): LeaderWatch => watchOf(deps, leader) };
}

/** Lets a signal the leader's identity was still being read for reach the host. */
async function delivered(watch: LeaderWatch): Promise<void> {
  await watch.identity;
  for (let turn = 0; turn < MICROTASK_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

function warnings(logger: MemoryLogger): readonly string[] {
  return logger
    .lines()
    .filter((line) => line.level === "warn")
    .map((line) => line.message);
}

describe("a pipe seat's leader with no scope", () => {
  test("runs while the life it was bound to runs, and has ended once that life has gone", async () => {
    const world = leading();
    world.pids.run(LEADER_PID);
    const watch = world.watch();
    expect(await isLeaderRunning(world.deps, watch)).toBe(true);
    world.pids.end(LEADER_PID);
    expect(await isLeaderRunning(world.deps, watch)).toBe(false);
  });

  test("has ended when another life has its pid", async () => {
    const world = leading();
    world.pids.run(LEADER_PID);
    const watch = world.watch();
    world.pids.end(LEADER_PID);
    world.pids.run(LEADER_PID);
    expect(await isLeaderRunning(world.deps, watch)).toBe(false);
  });

  test("is kept while the host cannot say whether it runs, never read as ended, and that is logged once", async () => {
    const world = leading();
    world.pids.run(LEADER_PID);
    const watch = world.watch();
    world.pids.obscure(LEADER_PID);
    expect(await isLeaderRunning(world.deps, watch)).toBe(true);
    expect(await isLeaderRunning(world.deps, watch)).toBe(true);
    expect(warnings(world.logger)).toEqual([
      "a pipe seat's leader is kept: the host cannot say whether it is still running",
    ]);
  });

  test("bound while the host could not read its start, is kept while the host cannot say whether a process has its pid", async () => {
    const world = leading();
    world.pids.run(LEADER_PID);
    world.pids.obscure(LEADER_PID);
    const watch = world.watch();
    expect(await isLeaderRunning(world.deps, watch)).toBe(true);
    expect(warnings(world.logger)).toHaveLength(1);
  });

  test("whose pid no process had when it was bound has ended", async () => {
    const world = leading();
    const watch = world.watch();
    expect(await isLeaderRunning(world.deps, watch)).toBe(false);
    expect(warnings(world.logger)).toEqual([]);
  });
});

describe("a signal for a pipe seat's leader", () => {
  test("reaches the process the leader was bound to", async () => {
    const world = leading();
    world.pids.run(LEADER_PID);
    const watch = world.watch();

    signalLeader(world.deps, watch, "SIGTERM");
    await delivered(watch);

    expect(world.pids.signals).toEqual([{ pid: LEADER_PID, signal: "SIGTERM" }]);
  });

  test("never reaches another process that took the pid after the leader ended", async () => {
    const world = leading();
    world.pids.run(LEADER_PID);
    const watch = world.watch();
    world.pids.end(LEADER_PID);
    world.pids.run(LEADER_PID);

    signalLeader(world.deps, watch, "SIGKILL");
    await delivered(watch);

    expect(world.pids.signals).toEqual([]);
  });

  test("is dropped, not failed, when the host cannot be asked about the leader at all", async () => {
    const world = leading();
    world.pids.run(LEADER_PID);
    const unasked: LeaderObservationDeps = { ...world.deps, pids: undefined };
    const leader = { seat: seatNamed("leader"), pid: LEADER_PID, scope: undefined, isSeenInScope: false };
    const watch = watchOf(unasked, leader);

    signalLeader(unasked, watch, "SIGTERM");
    await delivered(watch);

    expect(world.pids.signals).toEqual([]);
    expect(warnings(world.logger)).toEqual([]);
  });
});
