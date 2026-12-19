import { describe, expect, test } from "bun:test";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createPidControlMemory, type PidControlMemory } from "./pid-control.memory.ts";
import type { SeatExit } from "./seat.types.ts";
import {
  PIPE_REPLACE_GRACE_MS,
  type PipeProcessDeps,
  type RunningPipe,
  startPipeProcess,
} from "./seat-pipe-process.service.ts";

/*
 * A pipe seat's process holds only its leader's pid. It ends when its caller reports the exit or when its leader
 * is gone, and a process the seat let go of, or whose replacement never finished, reports nothing more.
 */

const LEADER_PID = 4000;
const POLL_MS = 1000;
/**
 * Long enough for a process still being watched to have found its leader gone, even one that waited out the
 * replacement grace first. Every case that expects a silence passes this long beside a case that expects the exit.
 */
const NOTICE_MS: number = PIPE_REPLACE_GRACE_MS + POLL_MS * 2;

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

function running(options: { hasReportConnection?(): boolean } = {}): Running {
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
    ...(options.hasReportConnection !== undefined && {
      hasReportConnection: options.hasReportConnection,
    }),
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

/** One turn of the event loop, which lets every settled promise run what follows it, however deep the chain. */
function settled(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("a pipe seat's process", () => {
  test("ends with no exit code or signal once its leader's life is gone and its caller reported nothing", async () => {
    const world = running();

    await world.pass(POLL_MS * 2);
    expect(world.exit()).toBeUndefined();
    world.pids.end(LEADER_PID);
    await world.pass(NOTICE_MS);

    expect(world.exit()).toEqual({ code: undefined, signal: undefined });
  });

  test("reports nothing about its leader once the seat has let it go", async () => {
    const world = running();

    world.pipe.process[Symbol.dispose]();
    world.pids.end(LEADER_PID);
    await world.pass(NOTICE_MS);

    expect(world.disposals).toHaveLength(1);
    expect(world.exit()).toBeUndefined();
  });

  test("never goes back to watching the old leader when the seat lets it go before a replacement finished", async () => {
    const world = running();

    world.pipe.beginReplace();
    world.pipe.process[Symbol.dispose]();
    world.pids.end(LEADER_PID);
    await world.pass(NOTICE_MS);

    expect(world.exit()).toBeUndefined();
  });

  test("goes back to watching the old leader when a replacement does not finish in its grace, and ends when it is gone", async () => {
    const world = running();

    world.pipe.beginReplace();
    world.pids.end(LEADER_PID);
    await world.pass(NOTICE_MS);

    expect(world.exit()).toEqual({ code: undefined, signal: undefined });
  });
});

describe("exit report grace for an open report connection", () => {
  test("waits one poll for an open report connection before marking a gone leader vanished", async () => {
    const world = running({ hasReportConnection: (): boolean => true });

    world.pids.end(LEADER_PID);
    await world.pass(POLL_MS);
    expect(world.exit()).toBeUndefined();

    world.pipe.finish({ code: 2, signal: undefined });
    await world.pass(POLL_MS * 2);
    expect(world.exit()).toEqual({ code: 2, signal: undefined });
  });

  test("still marks a gone leader vanished on the second poll if no exit report arrives", async () => {
    const world = running({ hasReportConnection: (): boolean => true });

    world.pids.end(LEADER_PID);
    await world.pass(POLL_MS);
    expect(world.exit()).toBeUndefined();

    await world.pass(POLL_MS);
    expect(world.exit()).toEqual({ code: undefined, signal: undefined });
  });

  test("ends on the first missing poll when the report connection is already closed", async () => {
    const world = running({ hasReportConnection: (): boolean => false });

    world.pids.end(LEADER_PID);
    await world.pass(POLL_MS);
    expect(world.exit()).toEqual({ code: undefined, signal: undefined });
  });
});
