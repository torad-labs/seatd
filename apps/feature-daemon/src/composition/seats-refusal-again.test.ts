import { describe, expect, test } from "bun:test";
import { launchOf } from "#features/seats/seat-pipe-launch.handler.ts";
import { REFUSAL_LOG_WINDOW_MS } from "#features/seats/seat-refusal-log.service.ts";
import type { MemoryLogLine } from "#kernel/logger.memory.ts";
import { CALLER_PID, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld } from "./_seat-world.ts";

/*
 * A held pipe seat's registration again whose new process is not in the seat's scope, over the real seat service wired
 * as the daemon root wires it (`_seat-world.ts`). A first registration whose process is not in its scope writes a
 * line (`seats-refusal-kinds.test.ts`); the registration again of a held seat writes the same one.
 */

const REFUSED = "a spawn was refused";
const HELD_BACK = "spawns were refused and their lines held back";
const RETRIES = 12;
const LATER_PID = 7300;

function refusalLines(world: SeatWorld): readonly MemoryLogLine[] {
  return world.logger.lines().filter((line) => line.message === REFUSED || line.message === HELD_BACK);
}

function fieldsOf(world: SeatWorld): readonly unknown[] {
  return refusalLines(world).map((line) => line.fields);
}

/** The registration again a launcher sends for a held seat's process, as `pipeSpawn` with `adopt` carries it. */
async function registeringAgain(world: SeatWorld, pid: number): Promise<unknown> {
  const seat = await started(world);
  world.scopes.loseLeader(seat.scope);
  const args = {
    seat: SEAT,
    provider: "/usr/bin/claude",
    workDir: "/srv/seatd",
    extraArgs: [],
    adopt: { pid, scope: seat.scope, token: seat.plan.token },
    hostSession: undefined,
  };
  return await launchOf(world.seats.pipes, args, { seat: SEAT, requester: { kind: "host" } });
}

describe("a held pipe seat's registration again whose process is not in its scope", () => {
  test("is refused to its caller and written once, as a first registration is, with the requester", async () => {
    const world = createSeatWorld({ isCapping: true });
    const answer = await registeringAgain(world, LATER_PID);
    expect(answer).toMatchObject({ ok: false });
    expect(fieldsOf(world)).toEqual([{ kind: "adoptNoScope", requester: "host" }]);
  });

  test("keeps the seat as it was: the process it ran is still its own", async () => {
    const world = createSeatWorld({ isCapping: true });
    await registeringAgain(world, LATER_PID);
    expect(world.seats.summary(SEAT)?.pid).toBe(CALLER_PID);
  });

  test("holds back its repeats and tells their count when the window ends", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    world.scopes.loseLeader(seat.scope);
    const adoption = {
      seat: SEAT,
      scope: seat.scope,
      token: seat.plan.token,
      requester: { kind: "host" },
    } as const;
    for (let attempt = 0; attempt < RETRIES; attempt += 1) {
      await world.seats.pipes.again({ ...adoption, pid: LATER_PID });
    }
    expect(fieldsOf(world)).toEqual([{ kind: "adoptNoScope", requester: "host" }]);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([
      { kind: "adoptNoScope", requester: "host" },
      { kind: "adoptNoScope", requester: "host", held: RETRIES - 1 },
    ]);
  });

  test("writes no line when the new process is in the scope", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    world.pids.run(LATER_PID);
    const answer = await world.seats.pipes.again({
      seat: SEAT,
      pid: LATER_PID,
      scope: seat.scope,
      token: seat.plan.token,
      requester: { kind: "host" },
    });
    expect(answer.ok).toBe(true);
    expect(refusalLines(world)).toEqual([]);
  });
});
