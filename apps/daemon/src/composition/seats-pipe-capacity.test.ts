import { describe, expect, test } from "bun:test";
import { scopeNamed } from "#kernel/_seat-names.ts";
import { CALLER_PID, SEAT } from "./_pipe-seat-world.ts";
import { createSeatWorld, spawnRequest } from "./_seat-world.ts";

/*
 * A pipe seat registered again at the seat ceiling, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`). After a restart its running process's scope is a survivor that already holds a slot, so
 * registering it again moves that slot to the seat rather than asking for a new one; a seat that asks for a new slot
 * at the same ceiling is still refused.
 */

const MAX_SEATS = 3;
const KEPT_TOKEN = "token-it-carries";
const PIPE_SCOPE = scopeNamed("seatd-spawn-desk-1-0abc.scope");

describe("a full fleet", () => {
  test("only the surviving pipe seat can reuse its slot, leaving the fleet full", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: MAX_SEATS });
    world.scopes.seedSurvivor(PIPE_SCOPE);
    await world.spawned(spawnRequest("lab-1"));
    await world.spawned(spawnRequest("lab-2"));
    const before = await world.seats.spawn(spawnRequest("lab-3"));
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
    const spawned = await world.seats.spawn(spawnRequest(SEAT), { external: adopted.value.external });
    expect(spawned).toMatchObject({ ok: true, value: { seat: SEAT, pid: CALLER_PID, token: KEPT_TOKEN } });
    expect(world.seats.summary(SEAT)).toMatchObject({ scope: PIPE_SCOPE, isPipe: true });
    expect(world.seats.liveCount()).toBe(MAX_SEATS);
    const after = await world.seats.spawn(spawnRequest("lab-4"));
    expect(after.ok === false && after.error.kind).toBe("capacityExhausted");
  });
});
