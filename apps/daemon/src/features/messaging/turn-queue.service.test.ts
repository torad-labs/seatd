import { describe, expect, test } from "bun:test";
import { message, queueWorld, TICK_MS } from "./_turn-queue-world.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";

const TEN_MINUTES_MS = 600_000;
const THREE_TICKS = 3;
const TWO_TICKS = 2;

describe("a message into an empty box", () => {
  test("text is entered verbatim once ready; logs contain only the seat, id and sender", async () => {
    const world = queueWorld();
    const caller = world.listener();

    world.setReady(false);
    await world.send(message("m1", "Ship it tonight.\nSecond line."), caller);
    await world.tick(THREE_TICKS);
    expect(world.entry.entered()).toEqual([]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);
    world.setReady(true);
    await world.tick();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
    expect(caller.heard[0]).toMatchObject({ id: "m1", receipt: "accepted", ahead: 0, from: "inbox" });
    expect(caller.heard[2]).toMatchObject({ id: "m1", receipt: "entered", seatWasIdle: true });
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["Ship it tonight.\nSecond line."]);
    expect(world.logger.lines()).toContainEqual(
      expect.objectContaining({ fields: { seat: world.seat, id: "m1", from: "inbox" } }),
    );
    expect(JSON.stringify(world.logger.lines())).not.toContain("Ship it tonight.");
  });

  test("a failed entry never retries or blocks the next; cancellation reports the final state of each", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.failNextEntry();

    await world.send(message("m1", "first"), caller);
    await world.send(message("m2", "a private thought", "telegram"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "refused"]);
    expect(caller.heard.find((answer) => "reason" in answer)).toMatchObject({ reason: "entry-failed" });
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "entering", "entered"]);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["a private thought"]);
    expect(world.logger.lines()).toContainEqual(
      expect.objectContaining({ fields: { seat: world.seat, id: "m2", from: "telegram" } }),
    );
    expect(JSON.stringify(world.logger.lines())).not.toContain("a private thought");
    await world.send({ kind: "cancel", id: "m1" }, caller);
    await world.send({ kind: "cancel", id: "m2" }, caller);
    await world.send({ kind: "cancel", id: "m3" }, caller);
    expect(caller.heard.filter((answer) => "cancel" in answer)).toEqual([
      expect.objectContaining({ cancel: "m1", receipt: "refused", reason: "already-final" }),
      expect.objectContaining({ cancel: "m2", receipt: "refused", reason: "already-entered" }),
      expect.objectContaining({ cancel: "m3", receipt: "refused", reason: "unknown-id" }),
    ]);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["a private thought"]);
  });
});

describe("a draft in the box", () => {
  test("only a new hold reason changes since, and entry waits for both draft and question to clear", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setBox("half a thought");

    await world.send(message("m1", "from the phone"), caller);
    // Retry immediately and again at ten minutes, with the same draft still in the box.
    await world.tick();
    world.clock.advance(TEN_MINUTES_MS - 2 * TICK_MS);
    await world.tick();

    const held = caller.heldOf("m1");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ reason: "draft-in-box", since: "2026-11-19T22:04:05.000Z" });
    expect(world.entry.box()).toBe("half a thought");
    expect(world.entry.entered()).toEqual([]);

    world.entry.setBox("");
    world.entry.showQuestion(true);

    await world.tick(TWO_TICKS);

    expect(caller.heldOf("m1")).toMatchObject([
      { reason: "draft-in-box", since: "2026-11-19T22:04:05.000Z" },
      { reason: "question-open", since: "2026-11-19T22:14:06.000Z" },
    ]);
    expect(world.clock.pendingTimers).toBe(0);
    world.entry.showQuestion(false);
    world.queue.ready();
    world.queue.ready();
    world.clock.advance(0);
    await world.settle();
    world.queue.ready();
    world.clock.advance(0);
    await world.settle();
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "held", "held", "entering", "entered"]);
    expect(world.entry.entered().map(({ text }) => text)).toEqual(["from the phone"]);
  });
});

async function failSettlement(world: ReturnType<typeof queueWorld>): Promise<void> {
  world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.finalAt !== undefined;
  world.clock.advance(TICK_MS);
  await world.settle();
  world.inbox.breaksUpdate = (): boolean => false;
}

describe("ids and followers", () => {
  test("a matching id follows the same entry through a failed settlement and never submits twice", async () => {
    const world = queueWorld();
    const first = world.listener();
    await world.send(message("m1", "once"), first);
    const again = world.listener();
    await world.send(message("m1", "once"), again);
    const other = world.listener();

    await world.send(message("m1", "something else"), other);

    expect(other.heard).toEqual([
      expect.objectContaining({ id: "m1", receipt: "refused", reason: "id-conflict" }),
    ]);
    expect(first.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
    expect(again.heard).toEqual(first.heard);
    // Asking again on the original connection replays the same history, not another entry.
    await world.send({ kind: "status", id: "m1" }, first);
    expect(first.heard).toEqual([...again.heard, ...again.heard]);
    await failSettlement(world);
    expect(first.receiptsOf("m1").at(-1)).toBe("entered");
    world.clock.advance(TICK_MS);
    await world.settle();
    expect(world.entry.entered()).toHaveLength(1);
    expect(world.clock.pendingTimers).toBe(0);
    expect(again.receiptsOf("m1").at(-1)).toBe("settled");
  });

  test("pending lists what waits with its done line, then follows a later message on the seat", async () => {
    const world = queueWorld();
    const sender = world.listener();
    world.entry.setBox("a draft");
    await world.send(message("m1", "first"), sender);
    await world.send(message("m2", "second"), sender);
    expect(sender.heldOf("m2")[0]).toMatchObject({ reason: "draft-in-box" });
    expect(sender.heard).toContainEqual(expect.objectContaining({ id: "m2", receipt: "accepted", ahead: 1 }));
    const watcher = world.listener();

    await world.send({ kind: "pending" }, watcher);

    expect(watcher.receiptsOf("m1")).toEqual(["accepted", "held"]);
    expect(watcher.receiptsOf("m2")).toEqual(["accepted", "held"]);
    expect(watcher.heard.at(-1)).toEqual({ pending: true, receipt: "done", count: 2 });

    await world.send(message("m3", "third"), sender);
    expect(watcher.receiptsOf("m3")).toContain("accepted");
    world.entry.setBox("");
    await world.tick();
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first", "second", "third"]);
  });
});

describe("cancel", () => {
  test("a held message ends cancelled for everyone following it, and nothing is typed", async () => {
    const world = queueWorld();
    const sender = world.listener();
    const watcher = world.listener();
    world.entry.setBox("a draft");
    await world.send(message("m1", "never mind"), sender);
    await world.send({ kind: "status", id: "m1" }, watcher);

    await world.send({ kind: "cancel", id: "m1" }, watcher);

    expect(watcher.actionAnswer("cancel")).toEqual({ cancel: "m1", receipt: "done" });
    expect(sender.receiptsOf("m1")).toEqual(["accepted", "held", "cancelled"]);
    expect(sender.heard.at(-1)).toEqual({ id: "m1", receipt: "cancelled", left: "none" });
    expect(watcher.receiptsOf("m1")).toEqual(sender.receiptsOf("m1"));
    expect(world.entry.entered()).toEqual([]);
    expect(world.entry.box()).toBe("a draft");
  });
});

describe("the seat ending", () => {
  test("refuses every waiting message and admits nothing after the seat has ended", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setBox("a draft");
    await world.send(message("m1", "waiting"), caller);

    world.queue.seatEnded("seat-gone");
    await world.send(message("m2", "too late"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "held", "refused"]);
    expect(caller.receiptsOf("m2")).toEqual(["refused"]);
    expect(world.inbox.find(world.seat, "m2")).toBeUndefined();
    expect(caller.heard.filter((answer) => "reason" in answer && answer.receipt === "refused")).toEqual([
      expect.objectContaining({ id: "m1", reason: "seat-gone" }),
      expect.objectContaining({ id: "m2", reason: "seat-gone" }),
    ]);
  });

  test("a seat that ends while a message goes in refuses it seat-gone", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.end();

    await world.send(message("m1", "hello"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "refused"]);
    expect(caller.heard.at(-1)).toMatchObject({ reason: "seat-gone" });
  });
});
