import { describe, expect, test } from "bun:test";
import { PIPE_LEFT_RUNNING_CAUSE } from "#features/seats/seat.types.ts";
import {
  CALLER_PID,
  HANDOVER_DEADLINE_MS,
  HOLDING,
  lookOnce,
  looks,
  SEAT,
  scopeNamed,
  settle,
  started,
} from "./_pipe-seat-world.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";

/*
 * How the daemon follows a pipe seat's leader (32-pipe-seats.md section 3), over the real seat service
 * (`_seat-world.ts`) and the host's processes and scopes in memory: a leader is gone once its process is, and never
 * for where it runs. A pid is bound to the process that had it, so a later process given the same pid is never taken
 * for the seat's or signalled. Registration also refuses another principal's token, and a planned stop that hands the
 * seats on ends a pipe seat's episode with a cause of its own.
 */

/** Looks enough to have ended a leader never seen in its scope, were there a limit on how long it may take. */
const MANY_LOOKS = 20;
const UNREPORTED = { code: undefined, signal: undefined };
const KEPT_TOKEN = "token-it-carries";

type Watched = ReturnType<SeatWorld["watch"]>;

/** Watches the pipe seat, which leaves the list as soon as it ends: its end is heard, never read from a row. */
function watch(world: SeatWorld): Watched {
  return world.watch(seatNamed(SEAT));
}

/** The one exit the watcher heard, once it heard it. */
async function exitOf(watched: Watched): Promise<ReturnType<typeof exitsHeard>[number] | undefined> {
  await until(() => exitsHeard(watched).length === 1);
  return exitsHeard(watched)[0];
}

describe("a pipe seat's leader", () => {
  test("not seen in its scope yet runs on, and ends the seat at the next look once its process is gone", async () => {
    for (const looksBefore of [0, MANY_LOOKS]) {
      const world = createSeatWorld({ isCapping: true });
      const { scope } = await started(world);
      const watched = watch(world);
      world.scopes.holdLeaderEntering(scope);
      await looks(world, looksBefore);
      expect(world.seats.isAlive(SEAT), String(looksBefore)).toBe(true);
      world.pids.end(CALLER_PID);
      await lookOnce(world);
      expect(await exitOf(watched), String(looksBefore)).toEqual(UNREPORTED);
    }
  });

  test("is signalled while its leader runs, and never through its pid once another process has it", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world);
    world.seats.signal(SEAT, "SIGINT");
    await until(() => world.pids.signals.length === 1);
    world.pids.end(CALLER_PID);
    world.pids.run(CALLER_PID);
    world.seats.signal(SEAT, "SIGINT");
    await settle();
    expect(world.pids.signals).toEqual([{ pid: CALLER_PID, signal: "SIGINT" }]);
  });
});

describe("an uncapped pipe seat", () => {
  test("requires a running process to adopt; a new owner of the same pid cannot keep the seat live", async () => {
    const world = createSeatWorld();
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: SEAT,
      pid: CALLER_PID,
      scope: undefined,
      token: KEPT_TOKEN,
    });
    expect(adopted.ok).toBe(false);
    const launch = world.seats.pipes.launch();
    const spawning = world.seats.spawn(spawnRequest(SEAT), { external: launch.external });
    const { token } = await launch.planned;
    world.pids.run(CALLER_PID);
    world.seats.pipes.report(SEAT, { token, event: { kind: "started", pid: CALLER_PID } });
    expect((await spawning).ok).toBe(true);
    const watched = watch(world);
    await lookOnce(world);
    expect(world.seats.isAlive(SEAT)).toBe(true);
    world.pids.end(CALLER_PID);
    world.pids.run(CALLER_PID);
    await lookOnce(world);
    expect(await exitOf(watched)).toBeDefined();
  });
});

describe("a pipe seat registered again", () => {
  const scope = scopeNamed("seatd-spawn-desk-1-0abc.scope");

  test("is refused under a token another principal of this daemon holds, which keeps it", async () => {
    const world = createSeatWorld({ isCapping: true });
    const other = await world.spawned(spawnRequest("other-1"));
    world.scopes.seedSurvivor(scope);
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: SEAT,
      pid: CALLER_PID,
      scope,
      token: other.token,
    });
    expect(adopted.ok).toBe(false);
    expect(world.access.identify(other.token)).toBe(seatNamed("other-1"));
  });
});

describe("a planned stop that hands the seats to the terminal holder", () => {
  test("ends a pipe seat's episode as left running with its caller, and leaves its process and scope be", async () => {
    const world = createSeatWorld({ isCapping: true, holding: HOLDING });
    const pipe = await started(world);
    await world.seats.drain({ deadlineMs: HANDOVER_DEADLINE_MS });
    expect(world.stampOf(pipe.spawned.episode)).toMatchObject({
      reason: "faultTruncated",
      cause: PIPE_LEFT_RUNNING_CAUSE,
    });
    expect(world.scopes.stops).not.toContain(pipe.scope);
    expect(world.pids.signals).toEqual([]);
  });
});
