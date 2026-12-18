import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { HOLDER_PID, settle, specFor } from "./_held-terminals-world.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS, type HeldTerminals } from "./held-terminals.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import { createTerminalHolderMemory, type TerminalHolderMemory } from "./terminal-holder.memory.ts";
import type { HolderEvents, TerminalHolder } from "./terminal-holder.port.ts";
import type { TerminalWaitObservation } from "./terminal-wait.port.ts";

/*
 * Asking the terminal holder whether a seat's leader waits on terminal input. The memory holder cannot see a
 * process's wait, so the holder here answers each question when the test says, as the real one does after a read.
 */

const START_IDENTITY = "start-1";
const CPU_TICKS = 10;
const SEEN_WAITING: TerminalWaitObservation = {
  sampledAt: 1,
  cpuTicks: CPU_TICKS,
  hasTerminalInputWait: true,
  reason: "the leader reads its terminal",
};

interface ObservingWorld {
  readonly clock: ManualClock;
  readonly memory: TerminalHolderMemory;
  readonly holding: HeldTerminals;
  /** Answers the oldest question the holder was asked and has not answered. */
  answer(observation: TerminalWaitObservation): void;
}

function observingWorld(): ObservingWorld {
  const clock = createManualClock();
  const memory = createTerminalHolderMemory({
    firstPid: 7000,
    holderPid: HOLDER_PID,
    replayBytes: 1024,
    now: () => clock.now(),
    build: undefined,
  });
  const questions: ((observation: TerminalWaitObservation) => void)[] = [];
  const holder: TerminalHolder = {
    connect: async (events: HolderEvents) => {
      const connected = await memory.connect(events);
      if (connected.ok) {
        connected.value.observeInput = (): Promise<TerminalWaitObservation> =>
          new Promise((resolve) => {
            questions.push(resolve);
          });
      }
      return connected;
    },
  };
  const processes = createProcessSignalsMemory();
  processes.run(HOLDER_PID);
  const holding = createHeldTerminals({
    holder,
    clock,
    logger: createMemoryLogger(),
    limits: DEFAULT_HOLDING_LIMITS,
    processes,
  });
  return {
    clock,
    memory,
    holding,
    answer: (observation: TerminalWaitObservation): void => {
      questions.shift()?.(observation);
    },
  };
}

async function spawnedIn(world: ObservingWorld): Promise<{ readonly process: SeatProcess }> {
  const taken = await world.holding.takeOver();
  if (!taken.ok) {
    throw new Error(taken.error.reason);
  }
  const started = await world.holding.launcher.spawn(specFor("eli-1"));
  if (!started.ok) {
    throw new Error(started.error.reason);
  }
  return { process: started.value };
}

function observe(world: ObservingWorld, process: SeatProcess): Promise<TerminalWaitObservation> {
  return world.holding.observeInput(process.pid, START_IDENTITY, { cpuTicks: CPU_TICKS });
}

describe("what the holder says of a leader waiting on its terminal", () => {
  test("is passed on when nothing about the terminal changed while it was asked", async () => {
    const world = observingWorld();
    const { process } = await spawnedIn(world);

    const asked = observe(world, process);
    await settle();
    world.answer(SEEN_WAITING);

    expect(await asked).toEqual(SEEN_WAITING);
  });

  test("is withheld when the holder was reconnected while it was asked: the answer belongs to a connection that ended", async () => {
    const world = observingWorld();
    const { process } = await spawnedIn(world);

    const asked = observe(world, process);
    await settle();
    world.memory.dropConnection();
    world.clock.advance(DEFAULT_HOLDING_LIMITS.retryMs);
    await settle();
    world.answer(SEEN_WAITING);

    expect(await asked).toMatchObject({ cpuTicks: null, hasTerminalInputWait: false });
  });

  test("is withheld when the seat let its process go while it was asked", async () => {
    const world = observingWorld();
    const { process } = await spawnedIn(world);

    const asked = observe(world, process);
    await settle();
    process[Symbol.dispose]();
    world.answer(SEEN_WAITING);

    expect(await asked).toMatchObject({ cpuTicks: null, hasTerminalInputWait: false });
  });
});
