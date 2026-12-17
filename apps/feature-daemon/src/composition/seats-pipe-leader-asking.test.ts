import { describe, expect, test } from "bun:test";
import { PIPE_GONE_AFTER_MS } from "#features/seats/seat-pipe-input.service.ts";
import { PIPE_LIVENESS_POLL_MS, PIPE_SCOPE_GRACE_MS } from "#features/seats/seat-pipes.service.ts";
import { lookOnce, type Planned, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, seatNamed, until } from "./_seat-world.ts";

/*
 * What following a pipe seat's leader costs the host while the seat's launcher is there to report its program's
 * exit (32-pipe-seats.md section 3), over the real seat service and the host's scopes in memory. A launcher holds an
 * ask open as seatd-pipe does, asking again as each one is answered; it reports its program's exit and then closes
 * its connection, which ends its ask.
 */

/** Looks enough to have asked the host a read on each of them, as the daemon did before the launcher vouched. */
const IDLE_LOOKS = 10;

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

async function looks(world: SeatWorld, count: number): Promise<void> {
  for (let look = 0; look < count; look += 1) {
    await lookOnce(world);
  }
}

describe("a pipe seat whose launcher holds an ask open", () => {
  test("asks the host nothing about its leader once a look found the leader in its scope", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    const launcher = askingLauncher(world, seat);
    await lookOnce(world);
    const asked = world.scopes.asked.memberships;
    await looks(world, IDLE_LOOKS);
    expect(world.scopes.asked.memberships).toBe(asked);
    expect(world.seats.isAlive(SEAT)).toBe(true);
    expect(launcher.refusals).toEqual([]);
  });
  test("ends at the next look after its launcher's connection is lost, when its leader left with no exit reported", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    const watched = world.watch(seatNamed(SEAT));
    const launcher = askingLauncher(world, seat);
    await lookOnce(world);
    world.scopes.loseLeader(seat.scope);
    launcher.loseConnection();
    await lookOnce(world);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([{ code: undefined, signal: undefined }]);
  });
  test("ends once its launcher stops asking, when its leader left with no exit reported", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    const watched = world.watch(seatNamed(SEAT));
    const launcher = askingLauncher(world, seat);
    await lookOnce(world);
    world.scopes.loseLeader(seat.scope);
    launcher.stopAsking();
    world.clock.advance(PIPE_GONE_AFTER_MS);
    await lookOnce(world);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([{ code: undefined, signal: undefined }]);
  });
  test("still looks for a leader that has not reached its scope, and ends it past the grace", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    const watched = world.watch(seatNamed(SEAT));
    askingLauncher(world, seat);
    world.scopes.loseLeader(seat.scope);
    const asked = world.scopes.asked.memberships;
    await lookOnce(world);
    expect(world.scopes.asked.memberships).toBeGreaterThan(asked);
    await looks(world, PIPE_SCOPE_GRACE_MS / PIPE_LIVENESS_POLL_MS);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toHaveLength(1);
  });
});
