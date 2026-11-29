import { describe, expect, test } from "bun:test";
import { builder, replyOf, settle } from "./_dispatch-world.ts";
import { DEADLINE_MS, running, shows, waitingWorld } from "./_waits-world.ts";

/** A compiled-in extension verb that waits on a seat's screen or its state, and is met (09-wire-protocol.md, Waiting verbs). */

describe("a waiting verb that waits on a screen", () => {
  test("answers once the screen shows what it waits for, and not before", async () => {
    const { world } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    const call = running(
      world.run("probeWaitScreen", { seat: "builder-a", text: "ready>", timeoutMs: DEADLINE_MS }),
    );
    shows(world, "booting\r\n");
    await settle();
    expect(call.isAnswered()).toBe(false);

    shows(world, "ready>");
    await settle();
    expect(replyOf(await call.answer)).toEqual({ met: true });
  });

  test("answers at once when the screen already shows it", async () => {
    const { world } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    shows(world, "ready>");
    await settle();
    expect(replyOf(await world.run("probeWaitScreen", { seat: "builder-a", text: "ready>" }))).toEqual({
      met: true,
    });
  });

  test("on a seat that has no screen yet, watches the screen its spawn opens", async () => {
    const { world } = waitingWorld();
    const call = running(
      world.run("probeWaitScreen", { seat: "builder-a", text: "ready>", timeoutMs: DEADLINE_MS }),
    );
    await settle();
    await world.features.spawnSeat("builder-a");
    shows(world, "ready>");
    await settle();
    expect(replyOf(await call.answer)).toEqual({ met: true });
  });
});

describe("a waiting verb that waits on a seat", () => {
  test("answers when the seat exits, with how it exited", async () => {
    const { world } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    const call = running(world.run("waitExit", { seat: "builder-a", timeoutMs: DEADLINE_MS }));
    await settle();
    expect(call.isAnswered()).toBe(false);

    world.features.processOf(builder).exit({ code: 3, signal: undefined });
    await settle();
    expect(replyOf(await call.answer)).toEqual({ met: true, state: "exited", exitCode: 3 });
  });

  test("answers when a kill ends the seat", async () => {
    const { world } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    const call = running(world.run("waitExit", { seat: "builder-a", timeoutMs: DEADLINE_MS }));
    await settle();
    await world.features.drive(world.run("kill", { seat: "builder-a" }));
    await settle();
    expect(replyOf(await call.answer)).toMatchObject({ met: true, state: "exited" });
  });

  test("a wait the call left behind when it answered ends as answered", async () => {
    const { world, leftBehind } = waitingWorld();
    await world.features.spawnSeat("builder-a");
    shows(world, "ready>");
    await settle();
    expect(replyOf(await world.run("waitEither", { seat: "builder-a", text: "ready>" }))).toEqual({
      met: true,
      by: "screen",
    });
    await settle();
    expect(leftBehind).toEqual([
      {
        kind: "ended",
        ending: "answered",
        view: {
          seat: builder,
          state: "running",
          pid: expect.any(Number),
          episodeLabel: undefined,
          exit: undefined,
        },
      },
    ]);
  });
});
