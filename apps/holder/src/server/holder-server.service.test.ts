import { describe, expect, test } from "bun:test";
import {
  encodeDetach,
  encodeHello,
  encodeRelease,
  encodeResize,
  encodeWrite,
} from "@seatd/holder-protocol/holder-encoders";
import {
  FRAME_LENGTH_BYTES,
  HOLDER_PROTOCOL_VERSION,
  MAX_HOLDER_FRAME_BYTES,
} from "@seatd/holder-protocol/holder-protocol";
import {
  BUILD,
  CAPABILITIES,
  controller,
  holderWorld,
  IDENTITY,
  kindsOf,
  nextTurn,
  REPLAY_BYTES,
  SPAWN,
  STARTED_AT,
  spawnThrough,
  TOKEN,
} from "./_holder-server-world.ts";
import { connectPeer, UNLIMITED_ROOM } from "./_memory-transport.ts";

/* One controller at a time, its hand-over, and per-terminal flood isolation, over memory sockets. */

const HELLO_DEADLINE_MS = 5000;
const EXITED_ZERO = { code: 0, signal: undefined };
const WIDE = { cols: 120, rows: 40 };
const PART_OF_A_FRAME = 3;
const MAX_UNAUTHENTICATED_CONNECTIONS = 16;
const textEncoder = new TextEncoder();

describe("hello", () => {
  test("invalid greetings never displace the authenticated controller", () => {
    const world = holderWorld();
    const incumbent = controller(world);
    const notHello = connectPeer(world.server);
    notHello.say(encodeDetach());
    expect(notHello.isDestroyed).toBe(true);
    expect(notHello.messages()).toEqual([]);

    const denied = connectPeer(world.server);
    denied.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: `${TOKEN}-wrong`, capabilities: [] }));
    expect(denied.messages()).toMatchObject([
      { kind: "refused", reason: expect.stringContaining("holder.token") },
    ]);
    expect(denied.isEnded).toBe(true);

    const incompatible = connectPeer(world.server);
    incompatible.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION + 1, token: TOKEN, capabilities: [] }));
    expect(incompatible.messages()).toMatchObject([
      { kind: "refused", reason: expect.stringContaining("protocol") },
    ]);
    expect(incompatible.isEnded).toBe(true);
    expect(kindsOf(incumbent.messages())).toEqual(["welcome", "heldEnd"]);
    expect(incumbent.isEnded).toBe(false);
    expect(incumbent.isDestroyed).toBe(false);
  });

  test("a frame too large to be one ends the connection", () => {
    const world = holderWorld();
    const peer = controller(world);
    const length = new Uint8Array(FRAME_LENGTH_BYTES);
    new DataView(length.buffer).setUint32(0, MAX_HOLDER_FRAME_BYTES);
    peer.sayBytes(length);
    expect(peer.isDestroyed).toBe(true);
  });
});

describe("connection cap", () => {
  test("the greeting cap refuses overflow until silent peers expire at the hello deadline", () => {
    const world = holderWorld();
    const held = Array.from({ length: MAX_UNAUTHENTICATED_CONNECTIONS }, () => connectPeer(world.server));
    world.clock.advance(HELLO_DEADLINE_MS - 1);
    const overflow = connectPeer(world.server);
    expect(held.every((peer) => !peer.isDestroyed)).toBe(true);
    expect(overflow.isDestroyed).toBe(true);
    world.clock.advance(1);
    expect(held.every((peer) => peer.isDestroyed)).toBe(true);
    expect(controller(world).messages()).toEqual([
      {
        kind: "welcome",
        protocol: HOLDER_PROTOCOL_VERSION,
        capabilities: [...CAPABILITIES],
        holder: IDENTITY,
        replayBytes: REPLAY_BYTES,
        build: BUILD,
      },
      { kind: "heldEnd" },
    ]);
  });
});

describe("a newer controller", () => {
  test("supersedes the older, which is told so and ended, and takes every terminal over with its replay", async () => {
    const world = holderWorld();
    const older = controller(world);
    const terminal = await spawnThrough(world, older);
    const before = textEncoder.encode("before".padEnd(REPLAY_BYTES, "."));
    terminal.emit(before);
    const newer = controller(world, { room: 0 });

    expect(kindsOf(older.messages()).slice(-1)).toEqual(["superseded"]);
    expect(older.isEnded).toBe(true);
    const olderCount = older.messages().length;
    // Live output arriving during a stalled hand-over belongs after the replay, and only to the new peer.
    terminal.emit("after");
    expect(newer.isDestroyed).toBe(false);
    expect(newer.writtenBytes()).toBe(0);
    newer.makeRoom(UNLIMITED_ROOM);
    expect(newer.messages()).toMatchObject([
      { kind: "welcome" },
      {
        kind: "terminal",
        id: 1,
        tag: SPAWN.tag,
        spawnedAt: STARTED_AT,
        pid: terminal.pid,
        offset: before.byteLength,
        replay: { isTruncated: false },
      },
      { kind: "replayData", id: 1, bytes: before },
      { kind: "replayEnd" },
      { kind: "heldEnd" },
      { kind: "data", id: 1, bytes: textEncoder.encode("after") },
    ]);
    expect(older.messages()).toHaveLength(olderCount);
  });
});

describe("a newer controller, after the older's terminals changed", () => {
  test("takes over an exited, resized terminal until release while an older frame finishes intact", async () => {
    const world = holderWorld();
    const older = controller(world);
    const terminal = await spawnThrough(world, older);
    older.say(encodeWrite({ id: 1, bytes: textEncoder.encode("ls\r") }));
    expect(terminal.written).toEqual([textEncoder.encode("ls\r")]);
    terminal.emit("one");
    older.say(encodeResize({ id: 1, ...WIDE }));
    expect(terminal.sizes).toEqual([WIDE]);
    terminal.emit("two");
    terminal.exit(EXITED_ZERO);
    terminal.endOutput();
    await nextTurn();
    const stalled = controller(world, { room: 0 });
    stalled.makeRoom(PART_OF_A_FRAME);
    const newer = controller(world);
    stalled.makeRoom(Number.MAX_SAFE_INTEGER);
    expect(kindsOf(stalled.messages())).toEqual(["welcome", "superseded"]);
    expect(newer.messages()).toMatchObject([
      { kind: "welcome" },
      { kind: "terminal", id: 1, exit: EXITED_ZERO, ...WIDE },
      { kind: "replayData", id: 1, bytes: textEncoder.encode("one") },
      { kind: "replayResize", id: 1, ...WIDE },
      { kind: "replayData", id: 1, bytes: textEncoder.encode("two") },
      { kind: "replayEnd" },
      { kind: "heldEnd" },
    ]);
    newer.say(encodeRelease({ id: 1 }));
    expect(world.table.snapshot()).toEqual([]);
  });
});

describe("release", () => {
  test("detach keeps a terminal for the next controller; release removes it", async () => {
    const world = holderWorld();
    const first = controller(world);
    const terminal = await spawnThrough(world, first);
    first.say(encodeDetach());
    expect(first.isEnded).toBe(true);
    const detached = first.messages();
    terminal.emit("unseen");
    expect(first.messages()).toEqual(detached);
    const next = controller(world);
    expect(next.messages()).toMatchObject([
      { kind: "welcome" },
      { kind: "terminal", id: 1, offset: "unseen".length },
      { kind: "replayData", id: 1, bytes: textEncoder.encode("unseen") },
      { kind: "replayEnd" },
      { kind: "heldEnd" },
    ]);
    next.say(encodeRelease({ id: 1 }));
    next.close();
    expect(kindsOf(controller(world).messages())).toEqual(["welcome", "heldEnd"]);
  });
});

const ONE_MIB = 1_048_576;

test("the default cap bounds a flood without disconnecting, then close settles flushed()", async () => {
  const world = holderWorld();
  const flooding = await spawnThrough(world, controller(world));
  const stalled = controller(world, { room: 0 });
  const warnings = (): readonly unknown[] =>
    world.logger.lines().filter((line) => line.message === "a flooding terminal had unread output dropped");
  const chunk = new Uint8Array(ONE_MIB);
  flooding.emit(chunk);
  expect(warnings()).toEqual([]);
  // Data frame headers put the second MiB over the default two-MiB wire budget.
  flooding.emit(chunk);
  expect(warnings()).toMatchObject([{ fields: { terminalId: 1 } }]);
  flooding.emit(chunk);
  expect(warnings()).toHaveLength(1);
  expect(stalled.isDestroyed).toBe(false);
  const flushed = world.server.flushed();
  stalled.close();
  await flushed;
  expect(stalled.isDestroyed).toBe(false);
});
