import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createPidControlMemory, type PidControlMemory } from "./pid-control.memory.ts";
import type { SeatExit } from "./seat.types.ts";
import { PIPE_REPLACE_WINDOW_MS } from "./seat-pipe-line.service.ts";
import { type PipeProcessDeps, type RunningPipe, startPipeProcess } from "./seat-pipe-process.service.ts";

/*
 * A pipe seat's process holds only its leader's pid. It ends when its caller reports the exit or when its leader
 * is gone, and a process the seat let go of, or whose replacement never finished, reports nothing more.
 */

const LEADER_PID = 4000;
const POLL_MS = 1000;
/**
 * Long enough for a process still being watched to have found its leader gone, even one that waited out the
 * replacement window first. Every case that expects a silence passes this long beside a case that expects the exit.
 */
const NOTICE_MS: number = PIPE_REPLACE_WINDOW_MS + POLL_MS * 2;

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
    pids,
    livenessPollMs: POLL_MS,
    isLauncherPresent: (): boolean => false,
    reportConnectionOf: () => undefined,
    isDraining: (): boolean => false,
  };
  const disposals: number[] = [];
  const pipe = startPipeProcess(
    deps,
    { seat: seat.value, pid: LEADER_PID, scope: undefined },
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
  test("a vanished leader ends the process, even one whose replacement never finished or whose pid is taken again", async () => {
    for (const phase of ["running", "replacing"]) {
      for (const pidThen of ["free", "taken"]) {
        const label = `${phase}, its pid ${pidThen}`;
        const world = running();
        await world.pass(POLL_MS * 2);
        expect(world.exit(), label).toBeUndefined();
        if (phase === "replacing") {
          world.pipe.beginReplace();
        }
        world.pids.end(LEADER_PID);
        if (pidThen === "taken") {
          world.pids.run(LEADER_PID);
        }
        await world.pass(NOTICE_MS);
        expect(world.exit(), label).toEqual({ code: undefined, signal: undefined });
      }
    }

    const adopted = running();
    expect(await adopted.pipe.process.stopTree?.(() => [])).toBe("stopped");
    await settled();
    expect(adopted.exit()).toEqual({ code: undefined, signal: undefined });

    const scopedAdopted = running();
    scopedAdopted.pids.end(LEADER_PID);
    scopedAdopted.pipe.process.checkExited?.();
    await settled();
    expect(scopedAdopted.exit()).toEqual({ code: undefined, signal: undefined });

    const replacing = running();
    replacing.pipe.beginReplace();
    expect(await replacing.pipe.process.stopTree?.(() => [])).toBe("stopped");
    await settled();
    expect(replacing.exit()).toBeUndefined();
  });

  test("disposal stops liveness observations, including any pending replacement grace", async () => {
    for (const phase of ["running", "replacing"]) {
      const world = running();
      if (phase === "replacing") {
        world.pipe.beginReplace();
      }
      world.pipe.process[Symbol.dispose]();
      world.pids.end(LEADER_PID);
      await world.pass(NOTICE_MS);
      expect(world.disposals, phase).toHaveLength(1);
      expect(world.exit(), phase).toBeUndefined();
    }
  });
});
