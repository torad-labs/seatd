import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import {
  line,
  OWNER_ONLY_FOLDER,
  OWNER_ONLY_SOCKET,
  ROOT,
  settle,
  takingTurns,
  world,
} from "./_inbox-sockets-world.ts";
import { createInboxTransportMemory } from "./inbox-transport.memory.ts";

describe("which seats get a socket", () => {
  test("only seats taking turns bind; a failed bind retries without interrupting a live pipe", async () => {
    const terminal = takingTurns("builder-a");
    const pipe = { ...takingTurns("desk"), isPipe: true };
    const { folder, listener, sockets, entry, pipeSession } = world([
      terminal,
      { ...takingTurns("builder-b"), canTakeTurns: false },
      pipe,
      { ...takingTurns("plain-pipe"), canTakeTurns: false, isPipe: true },
    ]);
    const terminalPath = `${ROOT}/inbox/builder-a.sock`;
    const pipePath = `${ROOT}/inbox/desk.sock`;
    listener.failNextBind(terminalPath);
    await sockets.reconcile();
    expect(listener.bound()).toEqual([pipePath]);
    expect(sockets.pathOf("builder-a")).toBeUndefined();
    expect(sockets.pathOf("builder-b")).toBeUndefined();
    expect(sockets.pathOf("plain-pipe")).toBeUndefined();
    const transport = createInboxTransportMemory();
    const connection = listener.connect(pipePath, transport);

    await sockets.reconcile();
    expect([...listener.bound()].sort()).toEqual([terminalPath, pipePath]);
    expect(folder.modeOf(undefined)).toBe(OWNER_ONLY_FOLDER);
    expect(folder.modeOf(terminalPath)).toBe(OWNER_ONLY_SOCKET);
    expect(folder.modeOf(pipePath)).toBe(OWNER_ONLY_SOCKET);
    expect(sockets.pathOf("builder-a")).toBe(terminalPath);
    connection?.received(line({ v: 1, id: "m1", text: "hello" }));
    await settle();
    expect(pipeSession.written()).toEqual([{ kind: "message", text: "hello", uuid: "uuid-1", isNow: false }]);
    expect(entry.entered()).toEqual([]);
    await sockets.stop();
  });
});

describe("renames", () => {
  test("a rename adds the alias link and a rename back removes it, and a message through the alias is the same message", async () => {
    const seat = takingTurns("builder-a");
    const { seats, folder, listener, sockets, entry } = world([seat]);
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
    const second = listener.connect(`${ROOT}/inbox/${folder.targetOf("review-a")}.sock`, viaAlias);
    second?.received(line({ v: 1, id: "m1", text: "hello" }));
    await settle();
    expect(viaLaunched.lines()).toContainEqual(expect.objectContaining({ id: "m1", receipt: "entered" }));
    expect(viaAlias.lines()).toEqual(viaLaunched.lines());
    expect(entry.entered().map(({ text }) => text)).toEqual(["hello"]);

    seats[0] = takingTurns("builder-a");
    await sockets.reconcile();
    expect(folder.targetOf("review-a")).toBeUndefined();
    expect(sockets.pathOf("review-a")).toBeUndefined();
  });
});

test("a name that moves to a seat listed before the one that had it reaches the new seat on every later look", async () => {
  const { seats, folder, listener, sockets } = world([
    takingTurns("builder-b"),
    takingTurns("builder-a", ["builder-a", "review"]),
  ]);
  await sockets.reconcile();
  expect(folder.targetOf("review")).toBe("builder-a");

  seats[0] = takingTurns("builder-b", ["builder-b", "review"]);
  seats[1] = takingTurns("builder-a", ["builder-a", "draft"]);
  for (const id of ["the-look-after-the-renames", "a-later-look"]) {
    await sockets.reconcile();
    expect(folder.targetOf("review"), id).toBe("builder-b");
    expect(folder.targetOf("draft"), id).toBe("builder-a");
    const caller = createInboxTransportMemory();
    const connection = listener.connect(`${ROOT}/inbox/${folder.targetOf("review")}.sock`, caller);
    connection?.received(line({ v: 1, id, text: "hello" }));
    await settle();
    expect(caller.lines(), id).toContainEqual(expect.objectContaining({ id, receipt: "entered" }));
  }
  await sockets.stop();
});

describe("seat loss and profile reloads", () => {
  test("followers of the same id on different seats learn whether the seat ended or lost its input box", async () => {
    const peer = takingTurns("builder-b");
    const { seats, entry, folder, listener, sockets } = world([takingTurns("builder-a"), peer]);
    await sockets.reconcile();
    entry.setBox("a draft");
    const gone = createInboxTransportMemory();
    const reloaded = createInboxTransportMemory();
    const request = line({ v: 1, id: "m1", text: "waiting" });
    listener.connect(`${ROOT}/inbox/builder-a.sock`, gone)?.received(request);
    listener.connect(`${ROOT}/inbox/builder-b.sock`, reloaded)?.received(request);
    await settle();

    seats.splice(0, seats.length, { ...peer, canTakeTurns: false });
    await sockets.reconcile();

    expect(gone.lines().at(-1)).toMatchObject({ id: "m1", receipt: "refused", reason: "seat-gone" });
    expect(reloaded.lines().at(-1)).toMatchObject({ id: "m1", receipt: "refused", reason: "no-input-box" });
    expect(gone.state.hasEnded).toBe(true);
    expect(reloaded.state.hasEnded).toBe(true);
    expect(folder.entries()).toEqual({ ok: true, value: [] });
    expect(listener.bound()).toEqual([]);
  });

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
});

describe("daemon restart", () => {
  test("the first look removes what a previous daemon left, and stop leaves the folder empty with every connection ended", async () => {
    const { folder, listener, sockets } = world([takingTurns("builder-a")]);
    folder.put("old-seat", "socket");
    folder.put("note", "file");
    await sockets.reconcile();
    expect(folder.entries()).toEqual({ ok: true, value: ["note"] });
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
