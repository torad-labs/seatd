import { describe, expect, test } from "bun:test";
import { message, queueWorld } from "./_turn-queue-world.ts";

const TEN_MINUTES_OF_TICKS = 600;
const THREE_TICKS = 3;
const TWO_TICKS = 2;

describe("a message into an empty box", () => {
  test("is accepted, then entering, then entered, with the text entered as it came and nothing stamped", async () => {
    const world = queueWorld();
    const caller = world.listener();

    await world.send(message("m1", "Ship it tonight.\nSecond line."), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
    expect(caller.heard[0]).toMatchObject({ id: "m1", receipt: "accepted", ahead: 0, from: "inbox" });
    expect(caller.heard[2]).toMatchObject({ id: "m1", receipt: "entered", seatWasIdle: true });
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["Ship it tonight.\nSecond line."]);
  });

  test("is logged with the seat, its id and who sent it, never its words", async () => {
    const world = queueWorld();

    await world.send(message("m1", "a private thought", "telegram"), world.listener());

    const lines = JSON.stringify(world.logger.lines());
    expect(lines).toContain("m1");
    expect(lines).toContain("telegram");
    expect(lines).not.toContain("a private thought");
  });

  test("an entry that failed is refused entry-failed, never retried, and the next message goes", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.failNextEntry();

    await world.send(message("m1", "first"), caller);
    await world.send(message("m2", "second"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "refused"]);
    expect(caller.heard.find((answer) => "reason" in answer)).toMatchObject({ reason: "entry-failed" });
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "entering", "entered"]);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["second"]);
  });
});

describe("a message into an empty box (2)", () => {
  test("waits while the daemon is not ready, then goes", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.setReady(false);

    await world.send(message("m1", "early"), caller);
    await world.tick(THREE_TICKS);
    expect(world.entry.entered()).toEqual([]);

    world.setReady(true);
    await world.tick();
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
  });
});

describe("a draft in the box", () => {
  test("holds the message draft-in-box with one since that never changes, and the draft is never touched, until the box is clear", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setBox("half a thought");

    await world.send(message("m1", "from the phone"), caller);
    await world.tick(TEN_MINUTES_OF_TICKS);

    const held = caller.heldOf("m1");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ reason: "draft-in-box", since: "2026-11-19T22:04:05.000Z" });
    expect(world.entry.box()).toBe("half a thought");
    expect(world.entry.entered()).toEqual([]);

    world.entry.setBox("");
    await world.tick();
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "held", "entering", "entered"]);
  });

  test("a new reason is written at once with a new since", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setBox("a draft");
    await world.send(message("m1", "hello"), caller);
    world.entry.setBox("");
    world.entry.showQuestion(true);

    await world.tick(TWO_TICKS);

    const reasons = caller.heldOf("m1").map((answer) => answer.reason);
    expect(reasons).toEqual(["draft-in-box", "question-open"]);
    const sinces = caller.heldOf("m1").map((answer) => answer.since);
    expect(sinces[1] === sinces[0]).toBe(false);
  });
});

describe("a draft in the box (2)", () => {
  test("a message behind a held one is held with its reason, and goes after it, in order", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setBox("a draft");

    await world.send(message("m1", "first"), caller);
    await world.send(message("m2", "second"), caller);

    expect(caller.heldOf("m2")[0]).toMatchObject({ reason: "draft-in-box" });
    expect(
      caller.heard.find((answer) => "id" in answer && answer.id === "m2" && answer.receipt === "accepted"),
    ).toMatchObject({ ahead: 1 });

    world.entry.setBox("");
    await world.tick();
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first", "second"]);
  });
});

describe("ids and followers", () => {
  test("the same id with the same text on a new connection replays its answers and is never entered twice", async () => {
    const world = queueWorld();
    await world.send(message("m1", "once"), world.listener());
    const again = world.listener();

    await world.send(message("m1", "once"), again);

    expect(again.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
    expect(world.entry.entered()).toHaveLength(1);
  });

  test("the same id with another text is refused id-conflict to that connection only", async () => {
    const world = queueWorld();
    const first = world.listener();
    await world.send(message("m1", "once"), first);
    const other = world.listener();

    await world.send(message("m1", "something else"), other);

    expect(other.heard).toEqual([
      expect.objectContaining({ id: "m1", receipt: "refused", reason: "id-conflict" }),
    ]);
    expect(first.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
    expect(world.entry.entered()).toHaveLength(1);
  });

  test("status of an id the daemon does not know is refused unknown-id on that id", async () => {
    const world = queueWorld();
    const caller = world.listener();

    await world.send({ kind: "status", id: "m9" }, caller);

    expect(caller.heard).toEqual([{ id: "m9", receipt: "refused", reason: "unknown-id", durable: true }]);
  });
});

describe("ids and followers (2)", () => {
  test("a dropped connection loses nothing: status on a new one replays and follows the message to entered", async () => {
    const world = queueWorld();
    const first = world.listener();
    world.entry.setBox("a draft");
    await world.send(message("m1", "keep me"), first);
    world.queue.drop(first);

    const second = world.listener();
    await world.send({ kind: "status", id: "m1" }, second);
    expect(second.receiptsOf("m1")).toEqual(["accepted", "held"]);

    world.entry.setBox("");
    await world.tick();
    expect(second.receiptsOf("m1")).toEqual(["accepted", "held", "entering", "entered"]);
    expect(first.receiptsOf("m1")).toEqual(["accepted", "held"]);
  });

  test("a second status on a connection already following replays from the start", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "hello"), caller);

    await world.send({ kind: "status", id: "m1" }, caller);

    expect(caller.receiptsOf("m1")).toEqual([
      "accepted",
      "entering",
      "entered",
      "accepted",
      "entering",
      "entered",
    ]);
  });
});

describe("ids and followers (3)", () => {
  test("pending lists what waits with its done line, then follows a later message on the seat", async () => {
    const world = queueWorld();
    const sender = world.listener();
    world.entry.setBox("a draft");
    await world.send(message("m1", "first"), sender);
    await world.send(message("m2", "second"), sender);
    const watcher = world.listener();

    await world.send({ kind: "pending" }, watcher);

    expect(watcher.receiptsOf("m1")).toEqual(["accepted", "held"]);
    expect(watcher.receiptsOf("m2")).toEqual(["accepted", "held"]);
    expect(watcher.heard.at(-1)).toEqual({ pending: true, receipt: "done", count: 2 });

    await world.send(message("m3", "third"), sender);
    expect(watcher.receiptsOf("m3")).toContain("accepted");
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
    expect(world.entry.entered()).toEqual([]);
    expect(world.entry.box()).toBe("a draft");
  });

  test("an entered message is refused already-entered, an ended one already-final, an unknown one unknown-id", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "done"), caller);
    world.entry.failNextEntry();
    await world.send(message("m2", "fails"), caller);

    await world.send({ kind: "cancel", id: "m1" }, caller);
    await world.send({ kind: "cancel", id: "m2" }, caller);
    await world.send({ kind: "cancel", id: "m3" }, caller);

    const answers = caller.heard.filter((answer) => "cancel" in answer);
    expect(answers).toEqual([
      expect.objectContaining({ cancel: "m1", receipt: "refused", reason: "already-entered" }),
      expect.objectContaining({ cancel: "m2", receipt: "refused", reason: "already-final" }),
      expect.objectContaining({ cancel: "m3", receipt: "refused", reason: "unknown-id" }),
    ]);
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
