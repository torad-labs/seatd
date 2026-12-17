import { expect, test } from "bun:test";
import { createFirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { scopeNamed } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed } from "./_seat-world.ts";

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/*
 * Every Claude Desktop session's launcher registering its running program again at once with a daemon that has just
 * restarted (32-pipe-seats.md section 4), as 44 did at 22:48 on November 23, 2026: each comes back a second after the
 * old daemon's connections closed, all in the same moment. The fleet is at its ceiling, every slot held by one of
 * their surviving scopes, so each registration takes the slot its own scope already holds, and none is refused for
 * the others' scopes, whatever order they land in. A launch of a new seat at that ceiling is still refused. The verbs
 * run as the daemon root wires them, over the real seat service.
 */

const SESSIONS = 44;
const FIRST_PID = 7100;
const PROVIDER = "/usr/bin/claude";
const WORK_DIR = "/home/op/project";
const HEX = 16;
const TOKEN_DIGITS = 64;

interface Running {
  readonly seat: string;
  readonly pid: number;
  readonly scope: string;
  readonly token: string;
  readonly hostSession: string;
}

/** One Desktop session's running program, as its launcher names it to the next daemon. */
function runningAt(index: number): Running {
  const digits = index.toString(HEX).padStart(2, "0");
  return {
    seat: `desk-${index}`,
    pid: FIRST_PID + index,
    scope: `seatd-spawn-desk-${index}-0a${digits}.scope`,
    token: digits.repeat(TOKEN_DIGITS / digits.length),
    hostSession: `local_2c9c7404-6835-4311-8fff-b11ab2550f${digits}`,
  };
}

/** A daemon just started, whose every slot a surviving scope of the run before holds. */
function restartedAtCeiling(sessions: readonly Running[]): SeatWorld {
  const world = createSeatWorld({ isCapping: true, maxSeats: sessions.length });
  for (const session of sessions) {
    world.scopes.seedSurvivor(scopeNamed(session.scope));
  }
  return world;
}

function pipeSpawnOf(world: SeatWorld): ReturnType<typeof pipeVerbs>["pipeSpawn"] {
  const firstLaunchBypass = createFirstLaunchBypass({ clock: world.clock, logger: world.logger });
  return pipeVerbs({ seats: world.seats, firstLaunchBypass }).pipeSpawn;
}

test("every session's launcher registering again at once at the ceiling is held again, under its own token", async () => {
  const sessions = Array.from({ length: SESSIONS }, (_unused, index) => runningAt(index + 1));
  const world = restartedAtCeiling(sessions);
  const pipeSpawn = pipeSpawnOf(world);
  const answers = await Promise.all(
    sessions.map((session) =>
      pipeSpawn.run({
        connectionLost: KEPT_CONNECTION,
        principal: { kind: "host" },
        args: {
          seat: session.seat,
          provider: PROVIDER,
          workDir: WORK_DIR,
          extraArgs: [],
          adopt: { pid: session.pid, scope: session.scope, token: session.token },
          hostSession: session.hostSession,
        },
      }),
    ),
  );
  const refused = answers.filter((answer) => answer.kind !== "reply");
  expect(refused).toEqual([]);
  expect(world.seats.liveCount()).toBe(SESSIONS);
  for (const session of sessions) {
    const seat = seatNamed(session.seat);
    expect(world.access.identify(session.token)).toBe(seat);
    expect(world.seats.summary(seat)).toMatchObject({
      pid: session.pid,
      scope: session.scope,
      isPipe: true,
      hostSession: session.hostSession,
    });
  }
  const another = await pipeSpawn.run({
    connectionLost: KEPT_CONNECTION,
    principal: { kind: "host" },
    args: {
      seat: "desk-new",
      provider: PROVIDER,
      workDir: WORK_DIR,
      extraArgs: [],
      adopt: undefined,
      hostSession: undefined,
    },
  });
  expect(another).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
});
