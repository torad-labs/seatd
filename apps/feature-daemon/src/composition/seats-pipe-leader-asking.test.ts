import { describe, expect, test } from "bun:test";
import { createPidControlMemory, type PidControlMemory } from "#features/seats/pid-control.memory.ts";
import type { PidIdentity, PidOnly, PidPresence } from "#features/seats/seat-pipe.port.ts";
import { PIPE_GONE_AFTER_MS } from "#features/seats/seat-pipe-input.service.ts";
import { CALLER_PID, lookOnce, looks, type Planned, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, seatNamed, until } from "./_seat-world.ts";

/*
 * What following a pipe seat's leader costs the host while the seat's launcher is there to report its program's
 * exit (32-pipe-seats.md section 3), over the real seat service and the host's processes in memory. A launcher holds an
 * ask open as seatd-pipe does, asking again as each one is answered; it reports its program's exit and then closes
 * its connection, which ends its ask.
 */

/** Looks enough to have asked the host a read on each of them, as the daemon did before the launcher vouched. */
const IDLE_LOOKS = 10;
const UNREPORTED = { code: undefined, signal: undefined };

/** A launcher holding an ask open for the seat, as seatd-pipe does, until it stops asking or loses its connection. */
interface AskingLauncher {
  /** What an ask was refused or failed with; a launcher that is refused stops asking. */
  readonly refusals: unknown[];
  stopAsking(): void;
  loseConnection(): void;
}

function askingLauncher(world: SeatWorld, seat: Planned): AskingLauncher {
  const connection = new AbortController();
  const refusals: unknown[] = [];
  let isAsking = true;
  const ask = (): void => {
    if (!isAsking || connection.signal.aborted) {
      return;
    }
    const asked = world.seats.pipes.inputs.takeInput(seat.plan.seat, {
      token: seat.plan.token,
      written: undefined,
      connectionLost: connection.signal,
    });
    void asked.then(
      (answer): void => {
        if (answer.ok) {
          ask();
        } else {
          refusals.push(answer.error);
        }
      },
      (error: unknown): void => {
        refusals.push(error);
      },
    );
  };
  ask();
  return {
    refusals,
    stopAsking: (): void => {
      isAsking = false;
    },
    loseConnection: (): void => connection.abort(),
  };
}

/** The host's processes, counting how often it was asked whether one is still there. */
interface CountedPids {
  readonly pids: PidControlMemory;
  asked(): number;
}

function countedPids(): CountedPids {
  const pids = createPidControlMemory();
  let asked = 0;
  return {
    pids: {
      ...pids,
      presenceOf: (target: PidIdentity | PidOnly): Promise<PidPresence> => {
        asked += 1;
        return pids.presenceOf(target);
      },
    },
    asked: () => asked,
  };
}

describe("a pipe seat whose launcher holds an ask open", () => {
  test("stops probing a known leader while connected but discovers its loss immediately on disconnect", async () => {
    const { pids, asked } = countedPids();
    const world = createSeatWorld({ isCapping: true, pids });
    const seat = await started(world);
    const watched = world.watch(seatNamed(SEAT));
    const launcher = askingLauncher(world, seat);
    await lookOnce(world);
    const askedByFirstLook = asked();
    expect(askedByFirstLook).toBeGreaterThan(0);
    await looks(world, IDLE_LOOKS);
    expect(asked()).toBe(askedByFirstLook);
    expect(world.seats.isAlive(SEAT)).toBe(true);
    expect(launcher.refusals).toEqual([]);
    world.pids.end(CALLER_PID);
    launcher.loseConnection();
    await lookOnce(world);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([UNREPORTED]);
  });

  test("ends once its launcher stops asking, when its leader ended with no exit reported", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    const watched = world.watch(seatNamed(SEAT));
    const launcher = askingLauncher(world, seat);
    await lookOnce(world);
    world.pids.end(CALLER_PID);
    launcher.stopAsking();
    world.clock.advance(PIPE_GONE_AFTER_MS);
    await lookOnce(world);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([UNREPORTED]);
  });

  test("ends at the first look when no look ever found its leader running, though its launcher still asks", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    const watched = world.watch(seatNamed(SEAT));
    askingLauncher(world, seat);
    world.pids.end(CALLER_PID);
    await lookOnce(world);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([UNREPORTED]);
  });
});
