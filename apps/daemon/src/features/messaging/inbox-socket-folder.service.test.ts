import { describe, expect, test } from "bun:test";
import { ROOT, takingTurns, world } from "./_inbox-sockets-world.ts";

describe("stale socket recovery and folder prepare retries", () => {
  test("a live socket is protected until its owner dies, then the stale socket is reclaimed", async () => {
    const { folder, listener, seats, sockets } = world([]);
    await sockets.reconcile();
    folder.put("builder-a", "socket");
    folder.markAlive("builder-a", true);
    seats.push(takingTurns("builder-a"));

    await sockets.reconcile();

    expect(listener.bound()).toEqual([]);
    expect(folder.entries()).toEqual({ ok: true, value: ["builder-a"] });

    folder.markAlive("builder-a", false);
    await sockets.reconcile();
    expect(listener.bound()).toEqual([`${ROOT}/inbox/builder-a.sock`]);
    expect(folder.entries()).toEqual({ ok: true, value: [] });
    await sockets.stop();
  });

  test("a seat that goes live beside one with a socket gets its own, and the first keeps its", async () => {
    const { listener, seats, sockets } = world([takingTurns("builder-a")]);
    await sockets.reconcile();
    seats.push(takingTurns("builder-b"));

    await sockets.reconcile();

    expect(listener.bound()).toEqual([`${ROOT}/inbox/builder-a.sock`, `${ROOT}/inbox/builder-b.sock`]);
    expect(sockets.pathOf("builder-a")).toBe(`${ROOT}/inbox/builder-a.sock`);
    expect(sockets.pathOf("builder-b")).toBe(`${ROOT}/inbox/builder-b.sock`);
    await sockets.stop();
  });

  test("a transient folder.prepare() failure retries on future reconciles instead of disabling the inbox", async () => {
    const { folder, listener, sockets } = world([takingTurns("builder-a")]);
    folder.failNextPrepare();

    await sockets.reconcile();
    expect(listener.bound()).toEqual([]);
    await sockets.reconcile();

    expect(listener.bound()).toEqual([`${ROOT}/inbox/builder-a.sock`]);
    await sockets.stop();
  });
});
