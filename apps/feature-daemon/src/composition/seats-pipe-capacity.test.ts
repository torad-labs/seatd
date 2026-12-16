import { describe, expect, test } from "bun:test";
import { CALLER_PID, SEAT, scopeNamed } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, spawnRequest } from "./_seat-world.ts";

/*
 * A pipe seat registered again at the seat ceiling (32-pipe-seats.md section 4), over the real seat service wired as
 * the daemon root wires it (`_seat-world.ts`). After a restart its running process's scope is a survivor that already
 * holds a slot, so registering it again moves that slot to the seat rather than asking for a new one; a seat that
 * asks for a new slot at the same ceiling is still refused.
 */

const MAX_SEATS = 3;
const KEPT_TOKEN = "token-it-carries";
const PIPE_SCOPE = scopeNamed("seatd-spawn-desk-1-0abc.scope");

/** A daemon whose fleet is full: two seats of its own, and the scope a pipe seat of the run before still runs in. */
async function fullFleet(): Promise<SeatWorld> {
  const world = createSeatWorld({ isCapping: true, maxSeats: MAX_SEATS });
  world.scopes.seedSurvivor(PIPE_SCOPE);
  await world.spawned(spawnRequest("eli-1"));
  await world.spawned(spawnRequest("eli-2"));
  return world;
}

describe("a full fleet", () => {
  test("admits a surviving pipe seat registering its own scope again", async () => {
    const world = await fullFleet();
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: SEAT,
      pid: CALLER_PID,
      scope: PIPE_SCOPE,
      token: KEPT_TOKEN,
    });
    if (!adopted.ok) {
      throw new Error(adopted.error);
    }
    const spawned = await world.seats.spawn(spawnRequest(SEAT), adopted.value.external);
    expect(spawned).toMatchObject({ ok: true, value: { seat: SEAT, pid: CALLER_PID, token: KEPT_TOKEN } });
    expect(world.seats.summary(SEAT)).toMatchObject({ scope: PIPE_SCOPE, isPipe: true });
    expect(world.seats.liveCount()).toBe(MAX_SEATS);
  });

  test("refuses a new seat, before and after the pipe seat takes its slot back", async () => {
    const world = await fullFleet();
    const before = await world.seats.spawn(spawnRequest("eli-3"));
    expect(before.ok === false && before.error.kind).toBe("capacityExhausted");
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: SEAT,
      pid: CALLER_PID,
      scope: PIPE_SCOPE,
      token: KEPT_TOKEN,
    });
    if (!adopted.ok) {
      throw new Error(adopted.error);
    }
    await world.seats.spawn(spawnRequest(SEAT), adopted.value.external);
    const after = await world.seats.spawn(spawnRequest("eli-4"));
    expect(after.ok === false && after.error.kind).toBe("capacityExhausted");
  });
});
