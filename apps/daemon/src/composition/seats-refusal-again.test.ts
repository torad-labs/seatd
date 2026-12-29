import { describe, expect, test } from "bun:test";
import type { MemoryLogLine } from "@seatd/host/logger.memory";
import { launchOf } from "#features/seats/seat-pipe-launch.handler.ts";
import { REFUSAL_LOG_WINDOW_MS } from "#features/seats/seat-refusal-log.service.ts";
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

describe("a held pipe seat's registration again", () => {
  test("a valid repeat stays quiet; losing the scope refuses a new leader and counts further retries", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    const adopt = { scope: seat.scope, token: seat.plan.token };
    const request = { seat: SEAT, requester: { kind: "host" } } as const;
    const launch = {
      seat: SEAT,
      provider: "/usr/bin/claude",
      workDir: "/srv/seatd",
      extraArgs: [],
      hostSession: undefined,
    };
    expect(
      (await launchOf(world.seats.pipes, { ...launch, adopt: { ...adopt, pid: CALLER_PID } }, request)).ok,
    ).toBe(true);
    expect(refusalLines(world)).toEqual([]);
    world.scopes.loseLeader(seat.scope);
    const later = { ...adopt, pid: LATER_PID };
    expect(await launchOf(world.seats.pipes, { ...launch, adopt: later }, request)).toMatchObject({
      ok: false,
    });
    expect(fieldsOf(world)).toEqual([{ kind: "adoptNoScope", requester: "host" }]);
    expect(world.seats.summary(SEAT)?.pid).toBe(CALLER_PID);
    for (let attempt = 1; attempt < RETRIES; attempt += 1) {
      expect((await world.seats.pipes.again({ ...request, ...later })).ok).toBe(false);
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
