import { describe, expect, test } from "bun:test";
import { line, ROOT, seatNamed, settle, takingTurns, world } from "./_inbox-sockets-world.ts";
import { createInboxTransportMemory } from "./inbox-transport.memory.ts";

describe("actions still waiting when the daemon stops", () => {
  test("closing a pipe inbox drops a pending cancel and leaves the message unchanged", async () => {
    const { inbox, listener, pipeSession, sockets } = world([
      { key: seatNamed("desk"), run: 1, names: ["desk"], canTakeTurns: true, isPipe: true },
    ]);
    await sockets.reconcile();
    pipeSession.startTurn();
    const transport = createInboxTransportMemory();
    const connection = listener.connect(`${ROOT}/inbox/desk.sock`, transport);
    connection?.received(line({ v: 1, id: "m1", text: "after the docs" }));
    await settle();
    connection?.received(line({ v: 1, cancel: "m1" }));
    await settle();
    expect(transport.lines()).not.toContainEqual(expect.objectContaining({ cancel: "m1" }));

    const before = inbox.listOpen();
    expect(before).toHaveLength(1);
    await sockets.stop();

    expect(inbox.listOpen()).toEqual(before);
    expect(transport.lines()).not.toContainEqual(expect.objectContaining({ cancel: "m1" }));
    expect(transport.state.hasEnded).toBe(true);
  });

  test("closing a terminal inbox leaves both rows unchanged even when the in-flight entry returns", async () => {
    const { entry, inbox, listener, sockets } = world([takingTurns("builder-a")]);
    await sockets.reconcile();
    const release = entry.holdNextEntry();
    const transport = createInboxTransportMemory();
    const connection = listener.connect(`${ROOT}/inbox/builder-a.sock`, transport);
    connection?.received(line({ v: 1, id: "m1", text: "in flight" }));
    connection?.received(line({ v: 1, id: "m2", text: "behind it" }));
    await settle();
    connection?.received(line({ v: 1, cancel: "m1" }));
    connection?.received(line({ v: 1, now: "m2" }));
    await settle();

    const before = inbox.listOpen();
    expect(before).toHaveLength(2);
    const stopping = sockets.stop();
    release({ kind: "entered", isSeatIdle: true });
    await stopping;

    expect(inbox.listOpen()).toEqual(before);
    expect(transport.lines()).not.toContainEqual(expect.objectContaining({ cancel: "m1" }));
    expect(transport.lines()).not.toContainEqual(expect.objectContaining({ now: "m2" }));
    expect(transport.state.hasEnded).toBe(true);
  });
});
