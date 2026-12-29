import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { line, ROOT, settle, takingTurns, world } from "./_inbox-sockets-world.ts";
import { createInboxTransportMemory } from "./inbox-transport.memory.ts";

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
