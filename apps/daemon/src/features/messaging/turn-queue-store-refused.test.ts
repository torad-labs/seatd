import { describe, expect, test } from "bun:test";
import { message, queueWorld } from "./_turn-queue-world.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";

/*
 * A store that refuses the row of an entry's answer, once the entry typed: the queue never types or enters the same
 * message a second time, and a message whose Enter never went is still delivered once.
 */

/** Looks enough for a message sent back to waiting to be typed again. */
const LATER_LOOKS = 3;

describe("a store that refuses the answer of an entry whose Enter went", () => {
  test("an uncertain answer the store refuses never sends the message back to waiting, so no later look types it again", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.confuseNextEntry();
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.stage === "final";

    await world.send(message("m1", "Ship it"), caller);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering"]);

    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick(LATER_LOOKS);

    expect(world.entry.entered()).toEqual([]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering"]);
    expect(world.inbox.find(world.seat, "m1")?.stage).not.toBe("waiting");
  });

  test("a refusal after Enter that the store refuses never sends the message back to waiting, so a turn the slow program took is not entered twice", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.failNextEntry({ isAfterEnter: true });
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.stage === "final";

    await world.send(message("m1", "Ship it"), caller);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["Ship it"]);

    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick(LATER_LOOKS);

    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["Ship it"]);
    expect(world.inbox.find(world.seat, "m1")?.stage).not.toBe("waiting");
  });
});

describe("a store that refuses the answer of an entry whose Enter never went, or that was entered", () => {
  test("a refusal before Enter that the store refuses goes back to waiting, and the next look delivers it once", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.failNextEntry();
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.stage === "final";

    await world.send(message("m1", "Ship it"), caller);
    expect(world.entry.entered()).toEqual([]);

    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick();

    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["Ship it"]);
  });

  test("an entered answer the store refuses stops the pass: the next message waits for the next look", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.setReady(false);
    await world.send(message("m1", "first"), caller);
    await world.send(message("m2", "second"), caller);
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.stage === "entered";

    world.setReady(true);
    await world.tick();
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first"]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering"]);
    expect(caller.receiptsOf("m2")).toEqual(["accepted"]);

    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick();
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first", "second"]);
  });
});
