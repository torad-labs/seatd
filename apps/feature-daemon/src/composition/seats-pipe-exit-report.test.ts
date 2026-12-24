import { describe, expect, test } from "bun:test";
import type { SeatHolding } from "#features/seats/seat-holding.port.ts";
import type { PipePlan } from "#features/seats/seat-pipe-launch.port.ts";
import { PIPE_EXIT_REPORT_GRACE_MS } from "#features/seats/seat-pipe-process.service.ts";
import { PIPE_LIVENESS_POLL_MS } from "#features/seats/seat-pipes.service.ts";
import { CLOSED_AS_IDLE } from "#kernel/verb-handler.ts";
import {
  CALLER_PID,
  HANDOVER_DEADLINE_MS,
  HOLDING,
  lookOnce,
  looks,
  SEAT,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, seatNamed, until } from "./_seat-world.ts";

/*
 * A pipe seat whose leader is gone before its launcher has said how it ended (32-pipe-seats.md section 3), over the
 * real seat service and the host's processes in memory: how it ended is the launcher's to say for as long as the launcher
 * may be there to say it, and a seat whose launcher is gone ends at the next look, with no exit.
 */

const REPORTED = { code: 0, signal: undefined };
const UNREPORTED = { code: undefined, signal: undefined };
/** The looks a launcher on a loaded machine was seen to take before it reported: 19 s after its program ended. */
const LATE_LOOKS = 9;
/** The looks that find a silent launcher's leader gone before the grace has passed since the first of them. */
const GRACE_LOOKS: number = PIPE_EXIT_REPORT_GRACE_MS / PIPE_LIVENESS_POLL_MS;
/** What becomes of a living launcher's connection once its program ended, and the look the daemon closes it before. */
const CONNECTIONS = [
  { connection: "open", closedAt: undefined },
  { connection: "closed as idle before the first look", closedAt: 0 },
  { connection: "closed as idle while the report is awaited", closedAt: 3 },
];

/** A stop of the daemon that waits for the seat's end. */
interface Stop {
  readonly stop: string;
  readonly holding: SeatHolding | undefined;
  /** The looks the seat's report was awaited for as the stop began. */
  readonly awaited: number;
  /** The looks the stop then takes. */
  readonly takes: number;
}

/** A stop that hands the seats on waits for no running pipe seat, so there the seat is being killed. */
const STOPS: readonly Stop[] = [
  { stop: "ending a running seat", holding: undefined, awaited: 0, takes: 2 },
  { stop: "ending a seat whose report is awaited", holding: undefined, awaited: 3, takes: 1 },
  { stop: "handing on, with a seat being killed", holding: HOLDING, awaited: 0, takes: 2 },
  { stop: "handing on, with a killed seat's report awaited", holding: HOLDING, awaited: 3, takes: 1 },
];

/** A seat the daemon has seen its leader in, and the connection its launcher is on. */
interface Running {
  readonly world: SeatWorld;
  readonly plan: PipePlan;
  readonly launcher: AbortController;
  exits(): ReturnType<typeof exitsHeard>;
  endProgram(): void;
}

async function running(holding?: SeatHolding): Promise<Running> {
  const world = createSeatWorld({ isCapping: true, ...(holding !== undefined && { holding }) });
  const launcher = new AbortController();
  const { plan } = await started(world, { connectionLost: launcher.signal });
  const watched = world.watch(seatNamed(SEAT));
  await lookOnce(world);
  return {
    world,
    plan,
    launcher,
    exits: () => exitsHeard(watched),
    endProgram: () => world.pids.end(CALLER_PID),
  };
}

/** Looks `count` times, the daemon closing the launcher's connection as idle before the look `closedAt` counts to. */
async function looksWhile({ world, launcher }: Running, count: number, closedAt?: number): Promise<void> {
  for (let look = 0; look < count; look += 1) {
    if (look === closedAt) {
      launcher.abort(CLOSED_AS_IDLE);
    }
    await lookOnce(world);
  }
}

describe("a pipe seat whose leader is gone with no exit reported yet", () => {
  test("ends as its launcher reports it, looks later, though the daemon closes its connection as idle", async () => {
    for (const { connection, closedAt } of CONNECTIONS) {
      const seat = await running();
      seat.endProgram();
      await looksWhile(seat, LATE_LOOKS, closedAt);
      const event = { kind: "exited", exit: REPORTED } as const;
      const taken = seat.world.seats.pipes.report(SEAT, { token: seat.plan.token, event });
      expect(taken, connection).toEqual({ ok: true, value: undefined });
      await until(() => seat.exits().length === 1);
      expect(seat.exits(), connection).toEqual([REPORTED]);
    }
  });

  test("ends at the next look once its launcher is gone, with the program or while its report is awaited", async () => {
    for (const awaited of [0, LATE_LOOKS]) {
      const { world, launcher, exits, endProgram } = await running();
      endProgram();
      await looks(world, awaited);
      expect(world.seats.isAlive(SEAT)).toBe(true);
      launcher.abort();
      await lookOnce(world);
      expect(exits(), `${awaited} looks awaited`).toEqual([UNREPORTED]);
    }
  });

  test("ends once a launcher that may be there has said nothing for the whole grace, and no sooner", async () => {
    for (const { connection, closedAt } of CONNECTIONS) {
      const seat = await running();
      seat.endProgram();
      await looksWhile(seat, GRACE_LOOKS, closedAt);
      expect(seat.world.seats.isAlive(SEAT), connection).toBe(true);
      await lookOnce(seat.world);
      expect(seat.exits(), connection).toEqual([UNREPORTED]);
    }
  });

  test("is waited for by a stopping daemon for one look more, not for the whole grace", async () => {
    for (const { stop, holding, awaited, takes } of STOPS) {
      const { world, endProgram } = await running(holding);
      if (holding !== undefined) {
        await world.seats.kill(SEAT);
      }
      if (awaited > 0) {
        endProgram();
        await looks(world, awaited);
      }
      const stopping = world.seats.drain({ deadlineMs: HANDOVER_DEADLINE_MS });
      let taken = 0;
      while ((await Promise.race([stopping, "waiting"])) === "waiting") {
        await lookOnce(world);
        taken += 1;
      }
      expect({ taken, ...(await stopping) }, stop).toEqual({ taken: takes, unsettled: 0 });
    }
  });
});
