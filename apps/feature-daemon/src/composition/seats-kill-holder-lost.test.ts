import { describe, expect, test } from "bun:test";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { createSeatWorld, exitsHeard, spawnRequest, until } from "./_seat-world.ts";
import { scopeOf } from "./_seats-fixtures.ts";

/*
 * A kill of a seat whose process's exit can no longer be reported as it happens, as when the terminal holder that
 * holds it stops answering, over the real seat service wired as the daemon root wires it (`_seat-world.ts`). A kill
 * waits for the process's exit only to say how it ended. Once that report cannot come and the leader is proven gone
 * from its scope, the seat ends on what is proven: it ended, and nobody saw how.
 */

describe("a kill of a seat whose holder stopped answering", () => {
  test("whose program had already ended with the holder ends at once, with no exit claimed", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const scope = scopeOf(world, seat);
    const watched = world.watch(seat.seat);
    // The holder's terminal closed: the program ended on the hangup, and systemd collected its emptied scope.
    world.processOf(seat).loseReports();
    await world.scopes.stop(scope);

    await world.seats.kill(seat.seat);

    expect(world.seats.list()).toEqual([]);
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
  });

  test("lost after its scope's stop landed ends at once, as killed, with no exit claimed", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    await world.seats.kill(seat.seat);
    // The stop ended the scope; the exit the holder would report has not come.
    expect(world.seats.list().map((row) => row.seat)).toEqual([seat.seat]);

    world.processOf(seat).loseReports();

    expect(world.seats.list()).toEqual([]);
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });

  test("whose leader is not proven gone from its scope waits for its exit", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    world.processOf(seat).loseReports();
    world.scopes.failNextStops(1);

    await world.seats.kill(seat.seat);

    expect(world.seats.list().map((row) => row.seat)).toEqual([seat.seat]);
    expect(exitsHeard(watched)).toEqual([]);
  });
});

describe("a kill in flight when the holder of its seat stops answering", () => {
  test("lost while the kill ends its still entering leader through the stalled holder, the kill answers once its leader is gone", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const scope = scopeOf(world, seat);
    world.scopes.holdLeaderEntering(scope);
    const held = world.processOf(seat);
    const watched = world.watch(seat.seat);
    // The holder takes the kill and stalls; its connection then closes, which answers the kill undelivered.
    const stalled = Promise.withResolvers<boolean>();
    held.stopExact = (): Promise<boolean> => stalled.promise;
    let isAnswered = false;
    const killing = world.seats.kill(seat.seat).then(() => {
      isAnswered = true;
    });
    await until(() => world.scopes.stops.length === 1);
    expect(isAnswered).toBe(false);

    // The holder dies: its terminal's hangup ends the wrapper before it entered its scope.
    world.scopes.loseLeader(scope);
    held.loseReports();
    stalled.resolve(false);
    await killing;

    expect(world.seats.list()).toEqual([]);
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
  });
});
