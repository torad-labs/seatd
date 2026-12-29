import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { line, ROOT, settle, takingTurns, world } from "./_inbox-sockets-world.ts";
import { createInboxTransportMemory } from "./inbox-transport.memory.ts";
import { NOW_REPLY_MS } from "./pending-actions.service.ts";
import { CANCEL_LOOK_MS } from "./pipe-queue.service.ts";
import { MEMORY_QUEUED_AFTER_MS } from "./pipe-session-launcher.memory.ts";

test("stopping with a pipe cancel and terminal entry pending closes both without changing their rows", async () => {
  const { entry, inbox, listener, pipeSession, sockets } = world([
    takingTurns("builder-a"),
    { ...takingTurns("desk"), isPipe: true },
  ]);
  await sockets.reconcile();
  pipeSession.startTurn();
  const pipeTransport = createInboxTransportMemory();
  const pipe = listener.connect(`${ROOT}/inbox/desk.sock`, pipeTransport);
  pipe?.received(line({ v: 1, id: "m1", text: "after the docs" }));
  const release = entry.holdNextEntry();
  const transport = createInboxTransportMemory();
  const connection = listener.connect(`${ROOT}/inbox/builder-a.sock`, transport);
  connection?.received(line({ v: 1, id: "m1", text: "in flight" }));
  connection?.received(line({ v: 1, id: "m2", text: "behind it" }));
  await settle();
  pipe?.received(line({ v: 1, cancel: "m1" }));
  connection?.received(line({ v: 1, cancel: "m1" }));
  connection?.received(line({ v: 1, now: "m2" }));
  await settle();

  const before = inbox.listOpen();
  expect(inbox.openOf(seatNamed("builder-a"))).toHaveLength(2);
  expect(inbox.openOf(seatNamed("desk"))).toHaveLength(1);
  expect(pipeTransport.lines()).not.toContainEqual(expect.objectContaining({ cancel: "m1" }));
  const stopping = sockets.stop();
  release({ kind: "entered", isSeatIdle: true });
  await stopping;

  expect(inbox.listOpen()).toEqual(before);
  expect(transport.lines()).not.toContainEqual(expect.objectContaining({ cancel: "m1" }));
  expect(transport.lines()).not.toContainEqual(expect.objectContaining({ now: "m2" }));
  expect(transport.state.hasEnded).toBe(true);
  expect(pipeTransport.lines()).not.toContainEqual(expect.objectContaining({ cancel: "m1" }));
  expect(pipeTransport.state.hasEnded).toBe(true);
});

interface ConnectedPipe extends ReturnType<typeof world> {
  send(request: Record<string, string>): Promise<void>;
  tick(): Promise<void>;
  lines(): readonly unknown[];
}
async function connectedPipe(): Promise<ConnectedPipe> {
  const desk = world([{ ...takingTurns("desk"), isPipe: true }]);
  await desk.sockets.reconcile();
  const transport = createInboxTransportMemory();
  const connection = desk.listener.connect(`${ROOT}/inbox/desk.sock`, transport);
  const send = async (request: Record<string, string>): Promise<void> => {
    connection?.received(line({ v: 1, ...request }));
    await settle();
  };
  const tick = async (): Promise<void> => {
    desk.clock.advance(CANCEL_LOOK_MS);
    desk.sockets.tick();
    await desk.sockets.settled();
    await settle();
  };
  return { ...desk, send, tick, lines: transport.lines };
}

test("a native program that queues priority yields once even on three presses", async () => {
  for (const running of [false, true]) {
    const { pipeSession, send, tick, clock, lines, sockets } = await connectedPipe();
    pipeSession.startTurn();
    pipeSession.queuePriority();
    if (running) {
      pipeSession.runTool("build");
    }
    await send({ id: "m1", text: "urgent" });
    await send({ now: "m1" });
    await send({ now: "m1" });
    await tick();
    await send({ now: "m1" });
    expect(pipeSession.written()).not.toContainEqual({ kind: "interrupt" });
    clock.advance(MEMORY_QUEUED_AFTER_MS);
    await tick();
    expect(
      lines().filter((answer) => typeof answer === "object" && answer !== null && "now" in answer),
    ).toEqual(Array.from({ length: 3 }, () => ({ now: "m1", receipt: "done" })));
    expect(pipeSession.written().at(-1)).toEqual({ kind: "interrupt" });
    expect(pipeSession.ran()).toEqual(["urgent"]);
    expect(pipeSession.isWorking()).toBe(true);
    await sockets.stop();
  }
});

test("a launcher gap keeps the promotion, and a second native withdrawal waits for its own dequeue", async () => {
  const { pipeSession, send, tick, lines, sockets } = await connectedPipe();
  pipeSession.startTurn();
  await send({ id: "m1", text: "first" });
  await send({ id: "m2", text: "second" });
  pipeSession.setLauncher("notTaken");
  await send({ now: "m1" });
  expect(lines()).not.toContainEqual(expect.objectContaining({ now: "m1" }));
  pipeSession.setLauncher("written");
  await tick();
  await send({ now: "m2" });
  await tick();
  await tick();
  expect(pipeSession.ran()).toEqual(["first", "second"]);
  expect(lines()).toContainEqual({ now: "m2", receipt: "done" });
  await sockets.stop();
});

test("a scoped late intake settles the same message after its queued answer", async () => {
  const { pipeSession, send, tick, clock, lines, sockets } = await connectedPipe();
  pipeSession.setTarget({ childId: "bridge", cancelScope: "scope" });
  pipeSession.startTurn();
  pipeSession.setIgnoresCancel(true);
  await send({ id: "m1", text: "urgent" });
  await send({ now: "m1" });
  clock.advance(NOW_REPLY_MS);
  await settle();
  expect(lines()).toContainEqual({ now: "m1", receipt: "done", delivery: "queued" });
  expect(lines()).not.toContainEqual(expect.objectContaining({ id: "m1", receipt: "entered" }));
  await send({ now: "m1" });
  clock.advance(NOW_REPLY_MS);
  await settle();
  expect(lines().at(-1)).toEqual({ now: "m1", receipt: "done", delivery: "queued" });
  pipeSession.endTurn();
  await tick();
  await send({ now: "m1" });
  expect(lines().at(-1)).toEqual({ now: "m1", receipt: "done" });
  expect(pipeSession.ran()).toEqual(["urgent"]);
  await sockets.stop();
});

test("withdrawal ends a waiting promotion, while a begun command satisfies one", async () => {
  const { pipeSession, send, tick, clock, lines, sockets } = await connectedPipe();
  pipeSession.setLauncher("notTaken");
  await send({ id: "m1", text: "waiting" });
  await send({ now: "m1" });
  await send({ cancel: "m1" });
  clock.advance(NOW_REPLY_MS);
  await settle();
  expect(lines()).toContainEqual({ now: "m1", receipt: "refused", reason: "already-final" });
  expect(lines()).not.toContainEqual(expect.objectContaining({ now: "m1", delivery: "queued" }));
  await send({ id: "m2", text: "/compact" });
  await send({ now: "m2" });
  pipeSession.delayNextStart();
  pipeSession.setLauncher("written");
  await tick();
  expect(lines()).toContainEqual({ now: "m2", receipt: "done" });
  expect(pipeSession.written().map((sent) => sent.kind)).toEqual(["message"]);
  await sockets.stop();
});

test("priority that takes over during the queue window is not itself interrupted", async () => {
  const { pipeSession, send, tick, clock, lines, sockets } = await connectedPipe();
  pipeSession.startTurn();
  pipeSession.queuePriority();
  await send({ id: "m1", text: "urgent" });
  await send({ now: "m1" });
  await tick();
  pipeSession.endTurn();
  clock.advance(MEMORY_QUEUED_AFTER_MS);
  await tick();
  expect(lines()).toContainEqual({ now: "m1", receipt: "done" });
  expect(pipeSession.written()).not.toContainEqual({ kind: "interrupt" });
  expect(pipeSession.ran()).toEqual(["urgent"]);
  expect(pipeSession.isWorking()).toBe(true);
  await sockets.stop();
});

test("an exit between observations confirms only the exact last turn, not another copy of its words", async () => {
  const { seats, pipeSession, send, lines, sockets } = await connectedPipe();
  pipeSession.startTurn();
  await send({ id: "m1", text: "same" });
  await send({ id: "m2", text: "same" });
  pipeSession.endTurn();
  seats.splice(0);
  await sockets.reconcile();
  expect(lines()).toContainEqual(expect.objectContaining({ id: "m1", receipt: "entered" }));
  expect(lines()).toContainEqual({ id: "m1", receipt: "settled" });
  expect(lines()).toContainEqual({ id: "m2", receipt: "uncertain", reason: "seat-gone" });
  expect(pipeSession.ran()).toEqual(["same"]);
  await sockets.stop();
});
