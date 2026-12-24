import { describe, expect, test } from "bun:test";
import { PIPE_LEFT_RUNNING_CAUSE } from "#features/seats/seat.types.ts";
import { PIPE_LIVENESS_POLL_MS, PIPE_SCOPE_GRACE_MS } from "#features/seats/seat-pipes.service.ts";
import {
  CALLER_PID,
  HANDOVER_DEADLINE_MS,
  HOLDING,
  lookOnce,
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
 * (`_seat-world.ts`) and the host's processes and scopes in memory: a leader is gone once it left the scope it was
 * seen in, or its pid is, and a pid is bound to the process that had it, so a later process given the same pid is
 * never taken for the seat's or signalled. Registration also refuses another principal's token, and a planned stop
 * that hands the seats on ends a pipe seat's episode with a cause of its own.
 */

/** How many looks find the leader outside its scope, its pid running, before it arrives. */
const LOOKS_BEFORE_ARRIVAL = 3;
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
  test("grace protects only a running leader awaiting its first scope entry, never a dead or departed leader", async () => {
    const world = createSeatWorld({ isCapping: true });
    const delayed = await started(world);
    const absent = await started(world, { seat: seatNamed("absent"), pid: CALLER_PID + 1 });
    const dead = await started(world, { seat: seatNamed("dead"), pid: CALLER_PID + 2 });
    const lateExit = watch(world);
    const missedExit = world.watch(absent.spawned.seat);
    const deadExit = world.watch(dead.spawned.seat);
    for (const pipe of [delayed, absent, dead]) {
      world.scopes.loseLeader(pipe.scope);
    }
    world.pids.end(CALLER_PID + 2);
    await lookOnce(world);
    expect(await exitOf(deadExit)).toEqual({ code: undefined, signal: undefined });
    for (let look = 1; look < LOOKS_BEFORE_ARRIVAL; look += 1) {
      await lookOnce(world);
    }
    expect(world.seats.isAlive(SEAT)).toBe(true);
    world.scopes.takeLeader(delayed.scope);
    await lookOnce(world);
    world.scopes.loseLeader(delayed.scope);
    await lookOnce(world);
    expect(await exitOf(lateExit)).toEqual({ code: undefined, signal: undefined });
    for (let look = LOOKS_BEFORE_ARRIVAL + 2; look < PIPE_SCOPE_GRACE_MS / PIPE_LIVENESS_POLL_MS; look += 1) {
      expect(exitsHeard(missedExit), String(look)).toEqual([]);
      await lookOnce(world);
    }
    expect(await exitOf(missedExit)).toEqual({ code: undefined, signal: undefined });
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
    const spawning = world.seats.spawn(spawnRequest(SEAT), launch.external);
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
