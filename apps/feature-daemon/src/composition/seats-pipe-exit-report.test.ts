import { describe, expect, test } from "bun:test";
import type { PipePlan } from "#features/seats/seat-pipe-launch.port.ts";
import { PIPE_EXIT_REPORT_GRACE_MS } from "#features/seats/seat-pipe-process.service.ts";
import { PIPE_LIVENESS_POLL_MS } from "#features/seats/seat-pipes.service.ts";
import { CLOSED_AS_IDLE } from "#kernel/verb-handler.ts";
import { lookOnce, looks, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, seatNamed, until } from "./_seat-world.ts";

/*
 * A pipe seat whose leader is gone before its launcher has said how it ended (32-pipe-seats.md section 3), over the
 * real seat service and the host's scopes in memory: how it ended is the launcher's to say for as long as the launcher
 * is there to say it, and a seat whose launcher is gone ends at the next look, with no exit.
 */

const REPORTED = { code: 0, signal: undefined };
const UNREPORTED = { code: undefined, signal: undefined };
/** The looks a launcher on a loaded machine was seen to take before it reported: 19 s after its program ended. */
const LATE_LOOKS = 9;
/** The looks that find a silent launcher's leader gone before the grace has passed since the first of them. */
const GRACE_LOOKS: number = PIPE_EXIT_REPORT_GRACE_MS / PIPE_LIVENESS_POLL_MS;

/** A seat whose leader left its scope once the daemon had seen it there, and the connection its launcher is on. */
interface LeaderGone {
  readonly world: SeatWorld;
  readonly plan: PipePlan;
  readonly launcher: AbortController;
  exits(): ReturnType<typeof exitsHeard>;
}

async function leaderGone(): Promise<LeaderGone> {
  const world = createSeatWorld({ isCapping: true });
  const launcher = new AbortController();
  const { plan, scope } = await started(world, { connectionLost: launcher.signal });
  const watched = world.watch(seatNamed(SEAT));
  await lookOnce(world);
  world.scopes.loseLeader(scope);
  return { world, plan, launcher, exits: () => exitsHeard(watched) };
}

describe("a pipe seat whose leader is gone with no exit reported yet", () => {
  test("ends as its launcher reports it, looks later, while the launcher is connected", async () => {
    const { world, plan, exits } = await leaderGone();
    await looks(world, LATE_LOOKS);
    const event = { kind: "exited", exit: REPORTED } as const;
    expect(world.seats.pipes.report(SEAT, { token: plan.token, event })).toEqual({
      ok: true,
      value: undefined,
    });
    await until(() => exits().length === 1);
    expect(exits()).toEqual([REPORTED]);
  });

  test("ends at the next look once its launcher is gone, with the program or while its report is awaited", async () => {
    for (const awaited of [0, LATE_LOOKS]) {
      const { world, launcher, exits } = await leaderGone();
      await looks(world, awaited);
      expect(world.seats.isAlive(SEAT)).toBe(true);
      launcher.abort();
      await lookOnce(world);
      expect(exits(), `${awaited} looks awaited`).toEqual([UNREPORTED]);
    }
  });

  test("ends once a connected launcher has said nothing for the whole grace, and no sooner", async () => {
    const { world, exits } = await leaderGone();
    await looks(world, GRACE_LOOKS);
    expect(world.seats.isAlive(SEAT)).toBe(true);
    await lookOnce(world);
    expect(exits()).toEqual([UNREPORTED]);
  });

  test("waits one look for a launcher whose idle connection the daemon closed, which connects again", async () => {
    const { world, launcher, exits } = await leaderGone();
    launcher.abort(CLOSED_AS_IDLE);
    await lookOnce(world);
    expect(world.seats.isAlive(SEAT)).toBe(true);
    await lookOnce(world);
    expect(exits()).toEqual([UNREPORTED]);
  });
});
