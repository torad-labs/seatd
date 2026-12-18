import { describe, expect, test } from "bun:test";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createPidControlMemory, type PidControlMemory } from "./pid-control.memory.ts";
import type { SeatExit } from "./seat.types.ts";
import { type PipeProcessDeps, type RunningPipe, startPipeProcess } from "./seat-pipe-process.service.ts";

/*
 * A pipe seat's process holds only its leader's pid. It ends when its caller reports the exit or when its leader
 * is gone, and a process the seat let go of, or whose replacement never finished, reports nothing more.
 */

const LEADER_PID = 4000;
const POLL_MS = 1000;
/** Longer than the grace an unfinished replacement waits before it watches the old leader again. */
const PAST_REPLACE_GRACE_MS = 40_000;
const MICROTASK_TURNS = 20;
/** Polls enough for a process that was still watched to have found its leader gone. */
const POLLS_AFTER_LET_GO = 5;

interface Running {
  readonly clock: ManualClock;
  readonly pids: PidControlMemory;
  readonly pipe: RunningPipe;
  readonly disposals: number[];
  /** The exit the process reported, or undefined while it has reported none. */
  exit(): SeatExit | undefined;
  /** Lets `ms` of the clock pass, a poll at a time, and every look it set going answer. */
  pass(ms: number): Promise<void>;
}

function running(): Running {
  const seat = parseSeatName("leader");
  if (!seat.ok) {
    throw new Error("test seat name is not canonical");
  }
  const clock = createManualClock();
  const pids = createPidControlMemory();
  pids.run(LEADER_PID);
  const deps: PipeProcessDeps = {
    clock,
    logger: createMemoryLogger(),
    membership: createContainmentMembershipMemory(),
    pids,
    scopeGraceMs: POLL_MS,
    livenessPollMs: POLL_MS,
    isLauncherPresent: (): boolean => false,
  };
  const disposals: number[] = [];
  const pipe = startPipeProcess(
    deps,
    { seat: seat.value, pid: LEADER_PID, scope: undefined, isSeenInScope: false },
    {
      onDisposed: (): void => {
        disposals.push(clock.now());
      },
    },
  );
  const seen: { exit: SeatExit | undefined } = { exit: undefined };
  void pipe.process.exited.then(
    (exit) => {
      seen.exit = exit;
    },
    (error: unknown) => {
      reportError(error);
    },
  );
  return {
    clock,
    pids,
    pipe,
    disposals,
    exit: (): SeatExit | undefined => seen.exit,
    pass: async (ms: number): Promise<void> => {
      for (let passed = 0; passed < ms; passed += POLL_MS) {
        await settled();
        clock.advance(POLL_MS);
      }
      await settled();
    },
  };
}

async function settled(): Promise<void> {
  for (let turn = 0; turn < MICROTASK_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

describe("a pipe seat's process", () => {
  test("ends with no exit code or signal once its leader's life is gone and its caller reported nothing", async () => {
    const world = running();

    await world.pass(POLL_MS * 2);
    expect(world.exit()).toBeUndefined();
    world.pids.end(LEADER_PID);
    await world.pass(POLL_MS * 2);

    expect(world.exit()).toEqual({ code: undefined, signal: undefined });
  });

  test("reports nothing about its leader once the seat has let it go", async () => {
    const world = running();

    world.pipe.process[Symbol.dispose]();
    world.pids.end(LEADER_PID);
    await world.pass(POLL_MS * POLLS_AFTER_LET_GO);

    expect(world.disposals).toHaveLength(1);
    expect(world.exit()).toBeUndefined();
  });

  test("never goes back to watching the old leader when the seat lets it go before a replacement finished", async () => {
    const world = running();

    world.pipe.beginReplace();
    world.pipe.process[Symbol.dispose]();
    world.pids.end(LEADER_PID);
    await world.pass(PAST_REPLACE_GRACE_MS);

    expect(world.exit()).toBeUndefined();
  });

  test("goes back to watching the old leader when a replacement does not finish in its grace, and ends when it is gone", async () => {
    const world = running();

    world.pipe.beginReplace();
    world.pids.end(LEADER_PID);
    await world.pass(PAST_REPLACE_GRACE_MS);

    expect(world.exit()).toEqual({ code: undefined, signal: undefined });
  });
});
