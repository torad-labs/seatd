import { describe, expect, test } from "bun:test";
import type { InboxAnswer } from "@seatd/protocol/inbox";
import { type Listener, listenerOf, message, type QueueWorld, queueWorld } from "./_turn-queue-world.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";
import { answerOf } from "./turn-inbox-answers.service.ts";

/*
 * A terminal seat's queue writes the turn inbox's store (35-durable-turn-inbox.md section 3.2, step C): a message is
 * stored before its first receipt, every answer before it is sent, each mark of section 4 before its key goes, and
 * an id it no longer holds is answered from the store.
 */

/** A connection that, as each answer reaches it, reads what the store holds of that message at that moment. */
function auditingListener(
  world: QueueWorld,
): Listener & { readonly storedAtEach: (StoredTurnMessage | undefined)[] } {
  const inner = listenerOf();
  const storedAtEach: (StoredTurnMessage | undefined)[] = [];
  return {
    ...inner,
    storedAtEach,
    write: (answer: InboxAnswer): void => {
      if ("id" in answer && answer.id !== undefined) {
        storedAtEach.push(world.inbox.find(world.seat, answer.id));
      }
      inner.write(answer);
    },
  };
}

/** Looks enough for a message sent back to waiting to be typed again. */
const LATER_LOOKS = 3;

function storedReceipts(row: StoredTurnMessage | undefined): string[] {
  return (row?.answers ?? []).map((answer) => answerOf(answer).receipt);
}

describe("the store before the receipt", () => {
  test("every answer a connection reads is already the last answer the store holds for its message", async () => {
    const world = queueWorld();
    const caller = auditingListener(world);

    await world.send(message("m1", "Ship it tonight."), caller);
    await world.tick();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
    expect(caller.storedAtEach.map((row) => storedReceipts(row).at(-1))).toEqual([
      "accepted",
      "entering",
      "entered",
      "settled",
    ]);
  });

  test("a settled message's row keeps its answers and history, and none of its words", async () => {
    const world = queueWorld();

    await world.send(message("m1", "a private thought"), world.listener());
    await world.tick();

    const row = world.inbox.find(world.seat, "m1");
    expect(row).toMatchObject({
      stage: "entered",
      text: "",
      sent: { text: "", attachments: [] },
      origin: "socket",
    });
    expect(row?.finalAt).toBeNumber();
    expect(row?.seam).toMatchObject({ kind: "terminal", attempts: 1 });
    expect(JSON.stringify(row)).not.toContain("a private thought");
  });

  test("a waiting message's row holds its words, at stage waiting with the hold it was answered", async () => {
    const world = queueWorld();
    world.entry.setBox("his own draft");

    await world.send(message("m1", "Ship it"), world.listener());

    const row = world.inbox.find(world.seat, "m1");
    expect(row).toMatchObject({ stage: "waiting", text: "Ship it", finalAt: undefined });
    expect(storedReceipts(row)).toEqual(["accepted", "held"]);
  });
});

describe("a store that refuses a write", () => {
  test("an insert it refuses ends the message store-failed to its connection, and nothing is ever typed", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.inbox.isInsertBroken = true;

    await world.send(message("m1", "Ship it"), caller);
    world.inbox.isInsertBroken = false;
    await world.tick();

    expect(caller.heard).toEqual([
      { id: "m1", receipt: "refused", reason: "store-failed", detail: expect.any(String) },
    ]);
    expect(world.entry.entered()).toEqual([]);
    expect(world.inbox.find(world.seat, "m1")).toBeUndefined();
  });

  test("a typing mark it refuses sends no key and no entering; the next look types the message once", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean =>
      row.seam.kind === "terminal" && row.seam.typingAt !== undefined;

    await world.send(message("m1", "Ship it"), caller);

    expect(world.entry.entered()).toEqual([]);
    expect(caller.receiptsOf("m1")).not.toContain("entering");
    expect(world.inbox.find(world.seat, "m1")?.stage).toBe("waiting");

    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick();

    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["Ship it"]);
    expect(caller.receiptsOf("m1").filter((receipt) => receipt === "entering")).toHaveLength(1);
  });

  test("an enter mark it refuses presses no Enter; the next look enters the message once", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean =>
      row.seam.kind === "terminal" && row.seam.enterAt !== undefined;

    await world.send(message("m1", "Ship it"), caller);

    expect(world.entry.entered()).toEqual([]);
    expect(caller.receiptsOf("m1")).not.toContain("entered");
    expect(caller.heldOf("m1").at(-1)).toMatchObject({ reason: "store-failed" });

    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick();

    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["Ship it"]);
    expect(caller.receiptsOf("m1").filter((receipt) => receipt === "entered")).toHaveLength(1);
  });
});

describe("a store that refuses a write after the message is in", () => {
  test("an answer it refuses is not sent", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.stage === "entered";

    await world.send(message("m1", "Ship it"), caller);

    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["Ship it"]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering"]);
  });

  test("a send-now it refuses is refused store-failed and leaves the message's place as it was", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.setReady(false);
    await world.send(message("m1", "first"), caller);
    await world.send(message("m2", "second"), caller);
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean =>
      row.seam.kind === "terminal" && row.seam.nowOrder > 0;

    await world.send({ kind: "now", id: "m2" }, caller);
    world.setReady(true);
    await world.tick();

    expect(caller.actionAnswer("now")).toEqual({ now: "m2", receipt: "refused", reason: "store-failed" });
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first", "second"]);
  });
});

describe("an id the queue no longer holds", () => {
  test("a finished id replays from the store after the seat's process ended and another started", async () => {
    const first = queueWorld();
    const caller = first.listener();
    await first.send(message("m1", "Ship it"), caller);
    await first.tick();
    first.queue.seatEnded("seat-gone");

    const next = queueWorld({ inbox: first.inbox, clock: first.clock });
    const asker = next.listener();
    await next.send({ kind: "status", id: "m1" }, asker);
    const resender = next.listener();
    await next.send(message("m1", "Ship it"), resender);
    const other = next.listener();
    await next.send(message("m1", "Something else"), other);
    await next.tick();

    expect(asker.heard).toEqual(caller.heard);
    expect(resender.heard).toEqual(caller.heard);
    expect(other.heard).toEqual([
      { id: "m1", receipt: "refused", reason: "id-conflict", detail: expect.any(String) },
    ]);
    expect(next.entry.entered()).toEqual([]);
  });

  test("a cancel or send-now of a finished id says it came too late; one the store never held is unknown", async () => {
    const first = queueWorld();
    await first.send(message("m1", "Ship it"), first.listener());
    await first.tick();
    first.queue.seatEnded("seat-gone");

    const next = queueWorld({ inbox: first.inbox, clock: first.clock });
    const caller = next.listener();
    await next.send({ kind: "cancel", id: "m1" }, caller);
    await next.send({ kind: "now", id: "m9" }, caller);

    expect(caller.heard).toEqual([
      { cancel: "m1", receipt: "refused", reason: "already-entered" },
      { now: "m9", receipt: "refused", reason: "unknown-id" },
    ]);
  });

  test("daemon detach leaves a waiting row and its followers unchanged", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.setReady(false);
    await world.send(message("m1", "Ship it"), caller);
    const before = world.inbox.find(world.seat, "m1");

    world.queue.detach();
    await world.send({ kind: "status", id: "m1" }, caller);

    expect(before).toMatchObject({ stage: "waiting", text: "Ship it" });
    expect(world.inbox.find(world.seat, "m1")).toEqual(before);
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);
  });
});

describe("rollback when persistence throws on status transitions", () => {
  test("a hold update that throws rolls back message.hold so the next tick persists and sends held", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setBox("a draft");
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean =>
      row.answers.some((raw) => answerOf(raw).receipt === "held");

    await world.send(message("m1", "wait for draft"), caller);
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick();
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "held"]);
    expect(storedReceipts(world.inbox.find(world.seat, "m1"))).toEqual(["accepted", "held"]);
  });

  test("a refuse update that throws rolls back message.status instead of marking it final in memory", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.breakNextEntry({ isBeforeTyping: true });
    world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.stage === "final";

    await world.send(message("m1", "Ship it"), caller);
    expect(caller.receiptsOf("m1")).toEqual(["accepted"]);
    expect(world.inbox.find(world.seat, "m1")?.stage).toBe("waiting");

    // Because status rolled back to waiting (matching the store), the next tick retries and delivers cleanly.
    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick();
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
  });
});

describe("a store that refuses the answer of an entry that was typed", () => {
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

    world.inbox.breaksUpdate = (): boolean => false;
    await world.tick();
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first", "second"]);
  });
});
