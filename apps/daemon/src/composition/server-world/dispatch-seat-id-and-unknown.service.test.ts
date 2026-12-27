import { describe, expect, test } from "bun:test";
import { createTurnInboxRepositoryMemory } from "#features/messaging/turn-inbox.repository.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  arrayAt,
  harness,
  isJsonObject,
  refusalOf,
  replyOf,
  seatNamed,
  settle,
  stringAt,
} from "./_dispatch-world.ts";

/*
 * Stable `seat_<episode>` ids and enriched `UNKNOWN_SEAT` refusals through the real dispatcher and feature services.
 */

const ELAPSED_MS = 18_000;
const BUILDER_SOCKET = "/root/inbox/builder-a.sock";
const SEAT_ID_PATTERN = /^seat_[1-9]\d*$/u;

function socketOf(name: SeatName): typeof BUILDER_SOCKET | undefined {
  if (name === seatNamed("builder-a")) {
    return BUILDER_SOCKET;
  }
  return undefined;
}

describe("stable seat_<episode> ids", () => {
  test("list emits id on every row, verbs accept it across renames, and a respawned seat gets a new id", async () => {
    const world = harness({ inboxOf: socketOf, turnInbox: createTurnInboxRepositoryMemory() });
    await world.features.spawnSeat("builder-a");

    const listed = replyOf(await world.run("list", {}));
    const [firstRow] = arrayAt(listed, "seats").filter(isJsonObject);
    expect(firstRow).toBeDefined();
    const firstId = stringAt(firstRow ?? {}, "id");
    expect(firstId).toMatch(SEAT_ID_PATTERN);

    expect(replyOf(await world.run("status", { seat: firstId }))).toMatchObject({ seat: firstId });
    expect(replyOf(await world.run("readScreen", { seat: firstId }))).toHaveProperty("frame");
    expect(replyOf(await world.run("resolveSession", { seat: firstId }))).toMatchObject({
      seat: "builder-a",
      inbox: BUILDER_SOCKET,
    });
    expect(replyOf(await world.run("seatUsage", { seats: [firstId] }))).toMatchObject({
      seats: [expect.objectContaining({ seat: "builder-a" })],
    });

    // Rename the live seat by its `seat_<n>` id and verify the same `seat_<n>` id still reaches it.
    expect(world.features.seats.rename(seatNamed(firstId), seatNamed("builder-renamed"))).toEqual({
      ok: true,
      value: {
        seat: seatNamed("builder-a"),
        from: seatNamed("builder-a"),
        to: seatNamed("builder-renamed"),
      },
    });
    expect(replyOf(await world.run("status", { seat: firstId }))).toMatchObject({ seat: firstId });
    expect(replyOf(await world.run("sendMessage", { seat: firstId, text: "hello" }))).toMatchObject({
      state: "queued",
    });

    // Kill the first generation and immediately spawn a new seat under the same name in the same millisecond;
    // the old id refuses rather than hitting the new generation.
    expect(replyOf(await world.run("kill", { seat: firstId }))).toEqual({ killed: true });
    await world.features.spawnSeat("builder-a");
    expect(refusalOf(await world.run("sendMessage", { seat: firstId, text: "same-ms" })).code).toBe(
      "UNKNOWN_SEAT",
    );
    world.features.clock.advance(ELAPSED_MS);
    await world.features.spawnSeat("builder-renamed");

    const secondList = replyOf(await world.run("list", {}));
    const renamedRow = arrayAt(secondList, "seats")
      .filter(isJsonObject)
      .find((row) => row.seat === "builder-renamed" && row.exited === false);
    const secondId = stringAt(renamedRow ?? {}, "id");
    expect(secondId).not.toBe(firstId);

    const staleRefusal = refusalOf(await world.run("sendMessage", { seat: firstId, text: "too late" }));
    expect(staleRefusal.code).toBe("UNKNOWN_SEAT");
    expect(staleRefusal.reason).toContain("was builder-a, exited 18s ago at ");
    expect(staleRefusal.reason).toContain("live with prefix 'builder-': builder-renamed");
  });
});

describe("enriched UNKNOWN_SEAT refusals", () => {
  test("reports when a finished worker exited and lists live seats sharing its campaign prefix", async () => {
    const world = harness();
    const { process: workerFive } = await world.features.spawnSeat("card-rows-close-worker-5");
    await world.features.spawnSeat("card-rows-close-coordinator");
    await world.features.spawnSeat("card-rows-close-worker-7");
    await world.features.spawnSeat("unrelated-seat");

    workerFive.exit({ code: 0, signal: undefined });
    await settle();
    world.features.clock.advance(ELAPSED_MS);

    const screenRefusal = refusalOf(await world.run("readScreen", { seat: "card-rows-close-worker-5" }));
    expect(screenRefusal.code).toBe("UNKNOWN_SEAT");
    expect(screenRefusal.reason).toContain("exited 18s ago at ");
    expect(screenRefusal.reason).toContain(
      "live with prefix 'card-rows-close-': card-rows-close-coordinator, card-rows-close-worker-7",
    );
    expect(screenRefusal.reason).not.toContain("unrelated-seat");
  });
});
