import { describe, expect, test } from "bun:test";
import {
  line,
  OWNER_ONLY_FOLDER,
  OWNER_ONLY_SOCKET,
  ROOT,
  seatNamed,
  settle,
  takingTurns,
  world,
} from "./_inbox-sockets-world.ts";
import { createInboxTransportMemory } from "./inbox-transport.memory.ts";

describe("which seats get a socket", () => {
  test("a seat that goes live and takes turns gets <seat>.sock, sealed 0600; a seat with no input box and a pipe seat get none", async () => {
    const seats = [
      takingTurns("builder-a"),
      { key: seatNamed("builder-b"), run: 1, names: ["builder-b"], canTakeTurns: false, isPipe: false },
    ];
    const { folder, listener, sockets } = world(seats);
    sockets.start();

    await sockets.reconcile();

    expect(listener.bound()).toEqual([`${ROOT}/inbox/builder-a.sock`]);
    expect(folder.modeOf(undefined)).toBe(OWNER_ONLY_FOLDER);
    expect(folder.modeOf(`${ROOT}/inbox/builder-a.sock`)).toBe(OWNER_ONLY_SOCKET);
    expect(sockets.pathOf("builder-a")).toBe(`${ROOT}/inbox/builder-a.sock`);
    expect(sockets.pathOf("builder-b")).toBeUndefined();
  });

  test("a pipe seat whose program has a pipe inbox gets a socket, and its messages go into the program as lines", async () => {
    const { listener, entry, pipeSession, sockets } = world([
      { key: seatNamed("desk"), run: 1, names: ["desk"], canTakeTurns: true, isPipe: true },
    ]);
    await sockets.reconcile();
    const transport = createInboxTransportMemory();

    listener.connect(`${ROOT}/inbox/desk.sock`, transport)?.received(line({ v: 1, id: "m1", text: "hello" }));
    await settle();

    expect(pipeSession.written()).toEqual([{ kind: "message", text: "hello", uuid: "uuid-1", isNow: false }]);
    expect(entry.entered()).toEqual([]);
  });

  test("a bind that fails is tried again at the next reconcile", async () => {
    const { listener, sockets } = world([takingTurns("builder-a")]);
    listener.failNextBind(`${ROOT}/inbox/builder-a.sock`);

    await sockets.reconcile();
    expect(listener.bound()).toEqual([]);
    await sockets.reconcile();

    expect(listener.bound()).toEqual([`${ROOT}/inbox/builder-a.sock`]);
  });
});

describe("renames", () => {
  test("a rename adds the alias link and a rename back removes it, and a message through the alias is the same message", async () => {
    const seat = takingTurns("builder-a");
    const { seats, folder, listener, sockets } = world([seat]);
    await sockets.reconcile();
    seats[0] = takingTurns("builder-a", ["builder-a", "review-a"]);

    await sockets.reconcile();

    expect(folder.targetOf("review-a")).toBe("builder-a");
    expect(sockets.pathOf("review-a")).toBe(`${ROOT}/inbox/review-a.sock`);

    const viaLaunched = createInboxTransportMemory();
    const viaAlias = createInboxTransportMemory();
    const first = listener.connect(`${ROOT}/inbox/builder-a.sock`, viaLaunched);
    first?.received(line({ v: 1, id: "m1", text: "hello" }));
    await settle();
    const second = listener.connect(`${ROOT}/inbox/builder-a.sock`, viaAlias);
    second?.received(line({ v: 1, id: "m1", text: "hello" }));
    await settle();
    expect(viaAlias.lines()).toEqual(viaLaunched.lines());

    seats[0] = takingTurns("builder-a");
    await sockets.reconcile();
    expect(folder.targetOf("review-a")).toBeUndefined();
    expect(sockets.pathOf("review-a")).toBeUndefined();
  });
});

describe("a seat that ends, and a daemon that stops", () => {
  test("a seat that ends loses its files at once, and a connection following a message is told refused seat-gone before it ends", async () => {
    const { seats, entry, folder, listener, sockets } = world([takingTurns("builder-a")]);
    await sockets.reconcile();
    entry.setBox("a draft");
    const transport = createInboxTransportMemory();
    listener
      .connect(`${ROOT}/inbox/builder-a.sock`, transport)
      ?.received(line({ v: 1, id: "m1", text: "waiting" }));
    await settle();

    seats.length = 0;
    await sockets.reconcile();

    expect(transport.lines().at(-1)).toMatchObject({ id: "m1", receipt: "refused", reason: "seat-gone" });
    expect(transport.state.hasEnded).toBe(true);
    expect(folder.entries()).toEqual({ ok: true, value: [] });
    expect(listener.bound()).toEqual([]);
  });

  test("a seat whose profile lost its input box has its messages refused no-input-box", async () => {
    const { seats, entry, listener, sockets } = world([takingTurns("builder-a")]);
    await sockets.reconcile();
    entry.setBox("a draft");
    const transport = createInboxTransportMemory();
    listener
      .connect(`${ROOT}/inbox/builder-a.sock`, transport)
      ?.received(line({ v: 1, id: "m1", text: "waiting" }));
    await settle();

    seats[0] = {
      key: seatNamed("builder-a"),
      run: 1,
      names: ["builder-a"],
      canTakeTurns: false,
      isPipe: false,
    };
    await sockets.reconcile();

    expect(transport.lines().at(-1)).toMatchObject({ id: "m1", receipt: "refused", reason: "no-input-box" });
    expect(listener.bound()).toEqual([]);
  });
});

describe("a seat that ends, and a daemon that stops (2)", () => {
  test("a profile reload that takes the input box away while a message goes in ends that message uncertain, and a message never started refused", async () => {
    const { seats, entry, listener, sockets } = world([takingTurns("builder-a")]);
    await sockets.reconcile();
    entry.holdNextEntry();
    const transport = createInboxTransportMemory();
    const connection = listener.connect(`${ROOT}/inbox/builder-a.sock`, transport);
    connection?.received(line({ v: 1, id: "m1", text: "in flight" }));
    connection?.received(line({ v: 1, id: "m2", text: "never started" }));
    await settle();

    seats[0] = {
      key: seatNamed("builder-a"),
      run: 1,
      names: ["builder-a"],
      canTakeTurns: false,
      isPipe: false,
    };
    await sockets.reconcile();

    const heard = transport.lines();
    expect(heard).toContainEqual(
      expect.objectContaining({ id: "m1", receipt: "uncertain", reason: "no-input-box" }),
    );
    expect(heard).toContainEqual(
      expect.objectContaining({ id: "m2", receipt: "refused", reason: "no-input-box" }),
    );
    expect(transport.state.hasEnded).toBe(true);
  });

  test("start removes what a previous daemon left, and stop leaves the folder empty with every connection ended", async () => {
    const { folder, listener, sockets } = world([takingTurns("builder-a")]);
    folder.put("old-seat", "socket");
    folder.put("note", "file");
    sockets.start();
    expect(folder.entries()).toEqual({ ok: true, value: ["note"] });
    await sockets.reconcile();
    const transport = createInboxTransportMemory();
    listener.connect(`${ROOT}/inbox/builder-a.sock`, transport);

    await sockets.stop();

    expect(transport.state.hasEnded).toBe(true);
    expect(listener.bound()).toEqual([]);
    expect(folder.entries()).toEqual({ ok: true, value: ["note"] });
  });
});

test("a replacement ends the old socket's waiting turn for its follower and the store", async () => {
  const seat = takingTurns("builder-a");
  const { seats, entry, inbox, listener, sockets } = world([seat]);
  const path = `${ROOT}/inbox/builder-a.sock`;
  await sockets.reconcile();
  entry.setBox("a draft");
  const transport = createInboxTransportMemory();
  listener.connect(path, transport)?.received(line({ v: 1, id: "m1", text: "old run only" }));
  await settle();

  seats[0] = { ...seat, run: seat.run + 1 };
  await sockets.reconcile();

  const ending = { id: "m1", receipt: "refused", reason: "seat-gone" };
  expect(transport.lines().at(-1)).toEqual(ending);
  expect(JSON.parse(inbox.find(seat.key, "m1")?.answers.at(-1) ?? "null")).toEqual(ending);
  expect(transport.state.hasEnded).toBe(true);
  expect(listener.bound()).toEqual([path]);
  await sockets.stop();
});

test.each([false, true])(
  "a stale socket refuses requests before the next look (pipe: %s)",
  async (isPipe) => {
    const seat = { ...takingTurns("builder-a"), isPipe };
    const { seats, entry, inbox, listener, pipeSession, sockets } = world([seat]);
    await sockets.reconcile();
    const transport = createInboxTransportMemory();
    const connection = listener.connect(`${ROOT}/inbox/builder-a.sock`, transport);
    seats[0] = { ...seat, run: seat.run + 1 };

    const requests = [
      { id: "m1", text: "not for the new run" },
      { status: "read" },
      { cancel: "m1" },
      { now: "m1" },
    ];
    for (const request of [...requests, { pending: true }, { stop: true }]) {
      connection?.received(line({ v: 1, ...request }));
    }
    await settle();

    const refusal = { receipt: "refused", reason: "seat-gone" };
    expect(transport.lines()).toEqual([
      { ...refusal, id: "m1" },
      { ...refusal, id: "read" },
      { ...refusal, cancel: "m1" },
      { ...refusal, now: "m1" },
      { ...refusal, pending: true },
      { ...refusal, stop: true },
    ]);
    expect(inbox.find(seat.key, "m1")).toBeUndefined();
    expect(entry.entered()).toEqual([]);
    expect(pipeSession.written()).toEqual([]);
    await sockets.stop();
  },
);

describe("draining and stopping the daemon", () => {
  test("settled waits while an entry pass is in flight and resolves once the entry finishes", async () => {
    const { entry, listener, sockets } = world([takingTurns("builder-a")]);
    await sockets.reconcile();
    const release = entry.holdNextEntry();
    const transport = createInboxTransportMemory();
    listener
      .connect(`${ROOT}/inbox/builder-a.sock`, transport)
      ?.received(line({ v: 1, id: "m1", text: "pasting chunks" }));
    await settle();

    let isSettled = false;
    const waiting = sockets.settled().then(() => {
      isSettled = true;
    });
    await settle();
    expect(isSettled).toBe(false);

    release();
    await waiting;
    expect(isSettled).toBe(true);
    expect(transport.lines().at(-1)).toMatchObject({ id: "m1", receipt: "entered" });
  });
});
