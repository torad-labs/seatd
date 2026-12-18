import { describe, expect, test } from "bun:test";
import { ROOT, takingTurns, world } from "./_inbox-sockets-world.ts";

describe("stale socket recovery and folder prepare retries", () => {
  test("a stale dead <seat>.sock present before bind is unlinked so listen succeeds", async () => {
    const { folder, listener, sockets } = world([takingTurns("builder-a")]);
    sockets.start();
    folder.put("builder-a", "socket");

    await sockets.reconcile();

    expect(listener.bound()).toEqual([`${ROOT}/inbox/builder-a.sock`]);
    expect(folder.entries()).toEqual({ ok: true, value: [] });
    await sockets.stop();
  });

  test("a live <seat>.sock is never unlinked or bound over", async () => {
    const { folder, listener, sockets } = world([takingTurns("builder-a")]);
    sockets.start();
    folder.put("builder-a", "socket");
    folder.markAlive("builder-a", true);

    await sockets.reconcile();

    expect(listener.bound()).toEqual([]);
    expect(folder.entries()).toEqual({ ok: true, value: ["builder-a"] });
    await sockets.stop();
  });

  test("a seat that goes live beside one with a socket gets its own, and the first keeps its", async () => {
    const { listener, seats, sockets } = world([takingTurns("builder-a")]);
    sockets.start();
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

    expect(sockets.start()).toBe(false);
    await sockets.reconcile();

    expect(listener.bound()).toEqual([`${ROOT}/inbox/builder-a.sock`]);
    await sockets.stop();
  });
});
