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

test("restart takes only current waiting work and distinguishes lost Enter from never-started work", async () => {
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
  const lost = messageFor("enter-mark", { seat: OTHER_SEAT });
  inbox.insert({ ...lost, stage: "entering", seam: { ...TERMINAL_WAITING, enterAt: lost.admittedAt } });

  const next = world([seat], { inbox });
  await next.sockets.reconcile();

  expect(inbox.openOf(SEAT).map((row) => row.id)).toEqual([waiting.id]);
  expect(inbox.openOf(OTHER_SEAT)).toEqual([]);
  expect(inbox.find(OTHER_SEAT, lost.id)?.answers.map(answerOf).at(-1)).toEqual({
    id: lost.id,
    receipt: "uncertain",
    reason: "seat-gone",
  });
  expect(inbox.find(SEAT, marked.id)?.answers.map(answerOf).at(-1)).toMatchObject({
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

test("failed binds keep each run's work until that seat disappears or is replaced", async () => {
  const inbox = createTurnInboxRepositoryMemory();
  const seat = { ...takingTurns(SEAT), run: RUN };
  const other = { ...takingTurns(OTHER_SEAT), run: RUN };
  const row = messageFor("waiting-for-socket");
  const peer = messageFor("waiting-on-peer", { seat: OTHER_SEAT, id: row.id });
  inbox.insert(row);
  inbox.insert(peer);
  const next = world([seat, other], { inbox });
  next.listener.failNextBind(`${ROOT}/inbox/${SEAT}.sock`);
  next.listener.failNextBind(`${ROOT}/inbox/${OTHER_SEAT}.sock`);

  await next.sockets.reconcile();
  expect(next.listener.bound()).toEqual([]);
  expect(inbox.listOpen()).toEqual([row, peer]);

  next.seats.pop();
  next.seats[0] = { ...seat, run: RUN + 1 };
  await next.sockets.reconcile();
  expect(next.listener.bound()).toEqual([`${ROOT}/inbox/${SEAT}.sock`]);
  expect(inbox.listOpen()).toEqual([]);
  const refusal = { id: row.id, receipt: "refused", reason: "seat-gone" } as const;
  expect(inbox.find(SEAT, row.id)?.answers.map(answerOf).at(-1)).toEqual(refusal);
  expect(inbox.find(OTHER_SEAT, row.id)?.answers.map(answerOf).at(-1)).toEqual(refusal);
  await next.sockets.stop();
});

test("one recovery sweep settles every interrupted watch according to its seat, not its stage", async () => {
  const inbox = createTurnInboxRepositoryMemory();
  const next = world([{ ...takingTurns(SEAT), run: RUN }], { inbox });
  const stages = ["entered", "returned"] as const;
  for (const stage of stages) {
    for (const seat of [SEAT, OTHER_SEAT]) {
      const row = messageFor(`${seat}-${stage}`, { seat, id: stage });
      inbox.insert({
        ...row,
        stage,
        answers: [...row.answers, storedAnswerOf({ id: row.id, receipt: stage })],
      });
    }
  }
  await next.sockets.reconcile();
  expect(inbox.listOpen()).toEqual([]);
  for (const stage of stages) {
    expect(inbox.find(SEAT, stage)?.answers.map(answerOf).slice(1)).toEqual([
      { id: stage, receipt: stage },
      { id: stage, receipt: "unconfirmed", reason: "watch-interrupted", detail: "seatd restarted" },
    ]);
    expect(inbox.find(OTHER_SEAT, stage)?.answers.map(answerOf).slice(1)).toEqual([
      { id: stage, receipt: stage },
      { id: stage, receipt: "unconfirmed", reason: "seat-gone" },
    ]);
  }
  await next.sockets.stop();
});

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

test("failed restart writes for gone and live seats do not block a healthy row or its socket", async () => {
  const inbox = breakableInbox();
  const gone = messageFor("gone", { seat: OTHER_SEAT });
  inbox.insert(gone);
  const marked = messageFor("mid-entry");
  const waiting = messageFor("unstarted");
  inbox.insert({ ...marked, stage: "entering", seam: { ...TERMINAL_WAITING, enterAt: marked.admittedAt } });
  inbox.insert(waiting);
  inbox.breaksUpdate = (row: StoredTurnMessage): boolean => row.id === marked.id || row.id === gone.id;
  const next = world([{ ...takingTurns(SEAT), run: RUN }], { inbox });

  await next.sockets.reconcile();
  expect(next.listener.bound()).toEqual([`${ROOT}/inbox/${SEAT}.sock`]);
  next.sockets.tick();
  await next.sockets.settled();
  expect(next.entry.entered().map(({ text }) => text)).toEqual([waiting.text]);
  expect(inbox.find(SEAT, marked.id)?.finalAt).toBeUndefined();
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
  "a stale socket replays stored answers but refuses fresh actions before reconciliation (pipe: %s)",
  async (isPipe) => {
    const seat = { ...takingTurns(SEAT), isPipe };
    const next = world([seat]);
    const path = `${ROOT}/inbox/${SEAT}.sock`;
    await next.sockets.reconcile();
    const sent = { v: 1, id: "m1", text: "once in this run" };
    const existing = createInboxTransportMemory();
    const connection = next.listener.connect(path, existing);
    connection?.received(line(sent));
    next.sockets.tick();
    await next.sockets.settled();

    const stored = next.inbox.find(seat.key, sent.id)?.answers.map(answerOf) ?? [];
    expect(stored).toContainEqual(expect.objectContaining({ receipt: "entered" }));
    const entered = [...next.entry.entered()];
    const written = [...next.pipeSession.written()];
    const heard = existing.lines().length;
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

    const requests = [
      { id: "fresh", text: "not for the new run" },
      { status: "read" },
      { cancel: "fresh" },
      { now: "fresh" },
      { pending: true },
      { stop: true },
    ];
    for (const request of requests) {
      connection?.received(line({ v: 1, ...request }));
    }
    next.sockets.tick();
    await next.sockets.settled();
    const refusal = { receipt: "refused", reason: "seat-gone" };
    expect(existing.lines().slice(heard)).toEqual([
      { ...refusal, id: "fresh" },
      { ...refusal, id: "read" },
      { ...refusal, cancel: "fresh" },
      { ...refusal, now: "fresh" },
      { ...refusal, pending: true },
      { ...refusal, stop: true },
    ]);
    expect(next.inbox.find(seat.key, "fresh")).toBeUndefined();
    expect(next.entry.entered()).toEqual(entered);
    expect(next.pipeSession.written()).toEqual(written);
    await next.sockets.stop();
  },
);
