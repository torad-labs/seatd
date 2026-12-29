import { describe, expect, test } from "bun:test";
import { builder, replyOf, settle } from "./_dispatch-world.ts";
import { DEADLINE_MS, running, waitingWorld } from "./_waits-world.ts";

/** A compiled-in extension verb that waits on a seat's state, and is met. */

describe("a waiting verb that waits on a seat", () => {
  test("a waiter from before the spawn and one that asks after it both see the seat run", async () => {
    const { world } = waitingWorld();
    const args = { seat: "builder-a", timeoutMs: DEADLINE_MS };
    const before = running(world.run("waitRunning", args));
    await settle();
    expect(before.isAnswered()).toBe(false);
    await world.features.spawnSeat("builder-a");
    await settle();
    expect(replyOf(await before.answer)).toEqual({ met: true });
    expect(replyOf(await world.run("waitRunning", args))).toEqual({ met: true });
  });

  test("answers when the seat exits", async () => {
    const { world } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    const call = running(world.run("waitExit", { seat: "builder-a", timeoutMs: DEADLINE_MS }));
    await settle();
    expect(call.isAnswered()).toBe(false);

    world.features.processOf(builder).exit({ code: 3, signal: undefined });
    await settle();
    expect(replyOf(await call.answer)).toEqual({ met: true, state: "exited" });
  });

  test("a wait the call left behind when it answered ends as answered", async () => {
    const { world, leftBehind } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    expect(replyOf(await world.run("waitEither", { seat: "builder-a" }))).toEqual({
      met: true,
      by: "running",
    });
    await settle();
    expect(leftBehind).toEqual([
      { kind: "ended", ending: "answered", view: { seat: builder, state: "running" } },
    ]);
  });
});
