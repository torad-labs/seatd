import { expect, test } from "bun:test";
import type { InboxAnswer } from "@seatd/protocol/inbox";
import { pipeQueueWorld } from "./_pipe-queue-world.ts";
import { listenerOf, message } from "./_turn-queue-world.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";
import { answerOf } from "./turn-inbox-answers.service.ts";

/*
 * A pipe seat's queue writes the turn inbox's store (35-durable-turn-inbox.md section 3.2, step C): a message is
 * stored before its first receipt, every answer before it is sent, and its `handed` mark before its line is offered.
 */

test("every answer a connection reads is already the last answer the store holds, and the row keeps no words once over", async () => {
  const world = pipeQueueWorld();
  const lastStored: (string | undefined)[] = [];
  const inner = listenerOf();
  const caller = {
    ...inner,
    write: (answer: InboxAnswer): void => {
      const row = world.inbox.find(world.seat, "m1");
      lastStored.push(row?.answers.map((stored) => answerOf(stored).receipt).at(-1));
      inner.write(answer);
    },
  };

  await world.send(message("m1", "Ship it"), caller);
  await world.tick();

  expect(inner.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
  expect(lastStored).toEqual(["accepted", "entering", "entered", "settled"]);
  const row = world.inbox.find(world.seat, "m1");
  expect(row).toMatchObject({
    stage: "entered",
    text: "",
    seam: { kind: "pipe", uuid: "uuid-1", write: "written" },
  });
  expect(row?.finalAt).toBeNumber();
});

test("an insert the store refuses ends the message store-failed, and no line is ever written", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.inbox.isInsertBroken = true;

  await world.send(message("m1", "Ship it"), caller);
  world.inbox.isInsertBroken = false;
  await world.tick();

  expect(caller.heard).toEqual([
    { id: "m1", receipt: "refused", reason: "store-failed", detail: expect.any(String) },
  ]);
  expect(world.session.written()).toEqual([]);
});

test("a handed mark the store refuses offers no line; the next look writes it once", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.inbox.breaksUpdate = (row: StoredTurnMessage): boolean =>
    row.seam.kind === "pipe" && row.seam.write === "handed";

  await world.send(message("m1", "Ship it"), caller);

  expect(world.session.written()).toEqual([]);
  expect(caller.receiptsOf("m1")).toEqual(["accepted"]);
  expect(world.inbox.find(world.seat, "m1")?.seam).toMatchObject({ phase: "waiting", write: "none" });

  world.inbox.breaksUpdate = (): boolean => false;
  await world.tick();

  expect(world.session.written()).toEqual([
    { kind: "message", text: "Ship it", uuid: "uuid-1", isNow: false },
  ]);
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
});

test("a program's message is still a program's to the daemon that starts while it waits, and a person's never is", async () => {
  const before = pipeQueueWorld();
  before.setReady(false);
  const caller = before.listener();
  await before.send({ kind: "message", id: "m1", text: "Built", from: "ci", isProgram: true }, caller);
  await before.send(message("m2", "Ship it"), caller);
  const waiting = ["m1", "m2"].flatMap((id) => before.inbox.find(before.seat, id) ?? []);
  expect(before.session.written()).toEqual([]);

  const after = pipeQueueWorld({ inbox: before.inbox, waiting });
  await after.tick();

  expect(after.session.written()).toMatchObject([
    { text: "Built", isProgram: true },
    { text: "Ship it", isProgram: undefined },
  ]);
});

test("a finished id replays from the store after the seat's process ended", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  await world.send(message("m1", "Ship it"), caller);
  await world.tick();
  world.queue.seatEnded("seat-gone");

  const next = pipeQueueWorld({ inbox: world.inbox });
  const asker = next.listener();
  await next.send({ kind: "status", id: "m1" }, asker);
  await next.send(message("m1", "Ship it"), asker);
  await next.tick();

  expect(asker.heard).toEqual([...caller.heard, ...caller.heard]);
  expect(next.session.written()).toEqual([]);
});
