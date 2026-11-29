import { expect, test } from "bun:test";
import { line, ROOT, takingTurns, world } from "./_inbox-sockets-world.ts";
import {
  messageFor,
  OTHER_SEAT,
  PIPE_WAITING,
  RUN,
  SEAT,
  TERMINAL_WAITING,
} from "./_turn-inbox-contract-fixtures.ts";
import { breakableInbox } from "./_turn-queue-world.ts";
import { createInboxTransportMemory } from "./inbox-transport.memory.ts";
import { createTurnInboxRepositoryMemory } from "./turn-inbox.repository.memory.ts";
import type { StoredTurnMessage } from "./turn-inbox.types.ts";
import { answerOf, storedAnswerOf } from "./turn-inbox-answers.service.ts";

test("a new queue takes only waiting work from its current run", async () => {
  const inbox = createTurnInboxRepositoryMemory();
  const seat = { ...takingTurns(SEAT), run: RUN };
  const waiting = messageFor("waiting");
  const marked = messageFor("marked");
  const earlier = messageFor("earlier");
  const missing = messageFor("missing", { seat: OTHER_SEAT });
  inbox.insert(waiting);
  inbox.insert({ ...marked, stage: "entering", seam: { ...TERMINAL_WAITING, typingAt: 1000 } });
  inbox.insert({ ...earlier, run: RUN - 1 });
  inbox.insert(missing);

  const next = world([seat], { inbox });
  await next.sockets.reconcile();

  expect(inbox.openOf(SEAT).map((row) => row.id)).toEqual([waiting.id]);
  expect(JSON.parse(inbox.find(SEAT, marked.id)?.answers.at(-1) ?? "null")).toMatchObject({
    receipt: "uncertain",
    reason: "write-unconfirmed",
    detail: "seatd restarted",
  });
  for (const row of [earlier, missing]) {
    expect(JSON.parse(inbox.find(row.seat, row.id)?.answers.at(-1) ?? "null")).toEqual({
      id: row.id,
      receipt: "refused",
      reason: "seat-gone",
    });
  }
  const transport = createInboxTransportMemory();
  const connection = next.listener.connect(`${ROOT}/inbox/${SEAT}.sock`, transport);
  connection?.received(line({ v: 1, status: waiting.id }));
  expect(transport.lines()).toEqual([{ id: waiting.id, receipt: "accepted", ahead: 0, from: "chat-app" }]);
  next.sockets.tick();
  await next.sockets.settled();
  expect(next.entry.entered().map(({ text }) => text)).toEqual([waiting.text]);
  await next.sockets.stop();
});

test("on restart an Enter marked for a seat that ended while down is uncertain, never refused", async () => {
  const inbox = createTurnInboxRepositoryMemory();
  const row = messageFor("enter-mark");
  inbox.insert({
    ...row,
    stage: "entering",
    seam: { ...TERMINAL_WAITING, enterAt: row.admittedAt },
  });

  const next = world([], { inbox });
  await next.sockets.reconcile();

  expect(inbox.listOpen()).toEqual([]);
  expect(JSON.parse(inbox.find(SEAT, row.id)?.answers.at(-1) ?? "null")).toEqual({
    id: row.id,
    receipt: "uncertain",
    reason: "seat-gone",
  });
  await next.sockets.stop();
});

test.each([true, false])("failed bind does not orphan a run (replaced: %s)", async (hasReplacement) => {
  const inbox = createTurnInboxRepositoryMemory();
  const seat = { ...takingTurns(SEAT), run: RUN };
  const row = messageFor("waiting-for-socket");
  inbox.insert(row);
  const next = world([seat], { inbox });
  next.listener.failNextBind(`${ROOT}/inbox/${SEAT}.sock`);

  await next.sockets.reconcile();
  expect(next.listener.bound()).toEqual([]);
  expect(inbox.openOf(SEAT)).toEqual([row]);

  if (hasReplacement) {
    next.seats[0] = { ...seat, run: RUN + 1 };
  } else {
    next.seats.length = 0;
  }
  await next.sockets.reconcile();

  expect(inbox.listOpen()).toEqual([]);
  expect(JSON.parse(inbox.find(SEAT, row.id)?.answers.at(-1) ?? "null")).toEqual({
    id: row.id,
    receipt: "refused",
    reason: "seat-gone",
  });
  await next.sockets.stop();
});

test.each(["entered", "returned"] as const)(
  "an open %s watch is unconfirmed at restart or seat end",
  async (stage) => {
    const inbox = createTurnInboxRepositoryMemory();
    const next = world([{ ...takingTurns(SEAT), run: RUN }], { inbox });
    const live = messageFor("survives");
    const gone = messageFor("gone", { seat: OTHER_SEAT });
    for (const row of [live, gone]) {
      inbox.insert({
        ...row,
        stage,
        answers: [...row.answers, storedAnswerOf({ id: row.id, receipt: stage })],
      });
    }

    await next.sockets.reconcile();

    expect(inbox.listOpen()).toEqual([]);
    expect(inbox.find(SEAT, live.id)?.answers.map(answerOf).slice(1)).toEqual([
      { id: live.id, receipt: stage },
      { id: live.id, receipt: "unconfirmed", reason: "watch-interrupted", detail: "seatd restarted" },
    ]);
    expect(inbox.find(OTHER_SEAT, gone.id)?.answers.map(answerOf).slice(1)).toEqual([
      { id: gone.id, receipt: stage },
      { id: gone.id, receipt: "unconfirmed", reason: "seat-gone" },
    ]);
    await next.sockets.stop();
  },
);

test("an absent pipe run is left alone while its process still exists, then refuses seat-gone", async () => {
  const inbox = createTurnInboxRepositoryMemory();
  let isAlive = true;
  const row = { ...messageFor("pipe-awaiting-adoption"), seam: PIPE_WAITING };
  inbox.insert(row);
  const next = world([], { inbox, isPipeRunAlive: (): Promise<boolean> => Promise.resolve(isAlive) });

  await next.sockets.reconcile();
  expect(inbox.listOpen()).toEqual([row]);

  isAlive = false;
  await next.sockets.reconcile();
  expect(inbox.listOpen()).toEqual([]);
  expect(JSON.parse(inbox.find(SEAT, row.id)?.answers.at(-1) ?? "null")).toMatchObject({
    receipt: "refused",
    reason: "seat-gone",
  });
  await next.sockets.stop();
});

test("a failing update for a gone seat cannot block a live seat's socket", async () => {
  const inbox = breakableInbox();
  const gone = messageFor("gone", { seat: OTHER_SEAT });
  inbox.insert(gone);
  inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.id === gone.id;
  const next = world([takingTurns(SEAT)], { inbox });

  await next.sockets.reconcile();
  expect(next.listener.bound()).toEqual([`${ROOT}/inbox/${SEAT}.sock`]);
  expect(inbox.openOf(OTHER_SEAT)).toEqual([gone]);

  inbox.breaksUpdate = (): boolean => false;
  await next.sockets.reconcile();
  expect(inbox.openOf(OTHER_SEAT)).toEqual([]);
  expect(inbox.find(OTHER_SEAT, gone.id)?.answers.map(answerOf).at(-1)).toMatchObject({
    receipt: "refused",
    reason: "seat-gone",
  });
  await next.sockets.stop();
});

test("a failing restart ending cannot block another row of the same live seat", async () => {
  const inbox = breakableInbox();
  const marked = messageFor("mid-entry");
  const waiting = messageFor("unstarted");
  inbox.insert({ ...marked, stage: "entering", seam: { ...TERMINAL_WAITING, enterAt: marked.admittedAt } });
  inbox.insert(waiting);
  inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.id === marked.id;
  const next = world([{ ...takingTurns(SEAT), run: RUN }], { inbox });

  await next.sockets.reconcile();
  expect(next.listener.bound()).toEqual([`${ROOT}/inbox/${SEAT}.sock`]);
  next.sockets.tick();
  await next.sockets.settled();
  expect(next.entry.entered().map(({ text }) => text)).toEqual([waiting.text]);
  expect(inbox.find(SEAT, marked.id)?.finalAt).toBeUndefined();
  await next.sockets.stop();
});

test("a Send now interrupted before any typing is taken up once without another interrupt", async () => {
  const row = messageFor("send-now");
  const inbox = createTurnInboxRepositoryMemory();
  inbox.insert({
    ...row,
    stage: "entering",
    seam: { ...TERMINAL_WAITING, nowOrder: 1, isInterrupted: true, attempts: 0 },
  });
  const next = world([{ ...takingTurns(SEAT), run: RUN }], { inbox });
  next.entry.setActivity("working");
  await next.sockets.reconcile();

  next.sockets.tick();
  await next.sockets.settled();
  next.sockets.tick();
  await next.sockets.settled();

  expect(next.entry.entered().map(({ text }) => text)).toEqual([row.text]);
  expect(next.entry.interrupts()).toBe(0);
  expect(
    inbox
      .find(SEAT, row.id)
      ?.answers.map(answerOf)
      .map(({ receipt }) => receipt),
  ).toEqual(["accepted", "entering", "entered"]);
  await next.sockets.stop();
});

test.each([false, true])(
  "a stale socket replays stored status and duplicate ids (pipe: %s)",
  async (isPipe) => {
    const seat = { ...takingTurns(SEAT), isPipe };
    const next = world([seat]);
    const path = `${ROOT}/inbox/${SEAT}.sock`;
    await next.sockets.reconcile();
    const sent = { v: 1, id: "m1", text: "once in this run" };
    next.listener.connect(path, createInboxTransportMemory())?.received(line(sent));
    next.sockets.tick();
    await next.sockets.settled();

    const stored = next.inbox.find(seat.key, sent.id)?.answers.map(answerOf) ?? [];
    expect(stored).toContainEqual(expect.objectContaining({ receipt: "entered" }));
    next.seats[0] = { ...seat, run: seat.run + 1 };
    const transport = createInboxTransportMemory();
    const stale = next.listener.connect(path, transport);
    stale?.received(line({ v: 1, status: sent.id }));
    stale?.received(line(sent));
    expect(transport.lines()).toEqual([...stored, ...stored]);

    stale?.received(line({ ...sent, text: "a different message" }));
    expect(transport.lines().at(-1)).toMatchObject({
      id: sent.id,
      receipt: "refused",
      reason: "id-conflict",
    });
    expect(next.inbox.find(seat.key, sent.id)?.answers.map(answerOf)).toEqual(stored);
    await next.sockets.stop();
  },
);
