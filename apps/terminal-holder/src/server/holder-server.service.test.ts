import { describe, expect, test } from "bun:test";
import {
  encodeDetach,
  encodeHello,
  encodeRelease,
  encodeResize,
} from "@seatd/holder-protocol/holder-encoders";
import { encodeRawFrame } from "@seatd/holder-protocol/holder-frames";
import {
  FRAME_LENGTH_BYTES,
  HOLDER_FRAME_KIND,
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
  spawnThrough,
  TOKEN,
} from "./_holder-server-world.ts";
import { connectPeer } from "./_memory-transport.ts";

/* Doc 20 section 4: one controller at a time, its hand-over, and per-terminal flood isolation, over memory sockets. */

const HELLO_DEADLINE_MS = 5000;
const EXITED_ZERO = { code: 0, signal: undefined };
const ONE_MIB = 1_048_576;
const FLOOD_MIB_COUNT = 5;
const WIDE = { cols: 120, rows: 40 };
const PART_OF_A_FRAME = 3;
const MAX_UNAUTHENTICATED_CONNECTIONS = 16;
const textEncoder = new TextEncoder();

describe("hello", () => {
  test("a controller with the token is welcomed with the holder's build, handed nothing held, and told heldEnd", () => {
    const world = holderWorld();
    const peer = controller(world);
    expect(peer.messages()).toEqual([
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

  test("a first frame that is not hello ends the connection with nothing sent", () => {
    const world = holderWorld();
    const peer = connectPeer(world.server);
    peer.say(encodeDetach());
    expect(peer.isDestroyed).toBe(true);
    expect(peer.messages()).toEqual([]);
  });

  test("a wrong token is refused, and the connection ends", () => {
    const world = holderWorld();
    const peer = connectPeer(world.server);
    peer.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: `${TOKEN}-wrong`, capabilities: [] }));
    expect(peer.messages()).toMatchObject([
      { kind: "refused", reason: expect.stringContaining("holder.token") },
    ]);
    expect(peer.isEnded).toBe(true);
  });

  test("a protocol the holder does not speak is refused", () => {
    const world = holderWorld();
    const peer = connectPeer(world.server);
    peer.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION + 1, token: TOKEN, capabilities: [] }));
    expect(peer.messages()).toMatchObject([{ kind: "refused", reason: expect.stringContaining("protocol") }]);
    expect(peer.isEnded).toBe(true);
  });

  test("a connection that says nothing is ended at the hello deadline", () => {
    const world = holderWorld();
    const peer = connectPeer(world.server);
    world.clock.advance(HELLO_DEADLINE_MS);
    expect(peer.isDestroyed).toBe(true);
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
  test("excess concurrent unauthenticated connections past the cap are dropped", () => {
    const world = holderWorld();
    const held = Array.from({ length: MAX_UNAUTHENTICATED_CONNECTIONS }, () => connectPeer(world.server));
    const overflow = connectPeer(world.server);
    expect(held.every((peer) => !peer.isDestroyed)).toBe(true);
    expect(overflow.isDestroyed).toBe(true);
  });
});

describe("a newer controller", () => {
  test("supersedes the older, which is told so and ended, and takes every terminal over with its replay", async () => {
    const world = holderWorld();
    const older = controller(world);
    const terminal = await spawnThrough(world, older);
    terminal.emit("before");
    const newer = controller(world);

    expect(kindsOf(older.messages()).slice(-1)).toEqual(["superseded"]);
    expect(older.isEnded).toBe(true);
    expect(kindsOf(newer.messages())).toEqual(["welcome", "terminal", "replayData", "replayEnd", "heldEnd"]);
    expect(newer.messages()[1]).toMatchObject({
      id: 1,
      tag: SPAWN.tag,
      offset: "before".length,
      replay: { isTruncated: false },
    });
    expect(newer.messages()[2]).toEqual({ kind: "replayData", id: 1, bytes: textEncoder.encode("before") });
  });

  test("gets the live frames from where its replay ends, and the older gets none", async () => {
    const world = holderWorld();
    const older = controller(world);
    const terminal = await spawnThrough(world, older);
    const newer = controller(world);
    const olderCount = older.messages().length;
    terminal.emit("after");
    expect(newer.messages().at(-1)).toEqual({ kind: "data", id: 1, bytes: textEncoder.encode("after") });
    expect(older.messages()).toHaveLength(olderCount);
  });
});

describe("a newer controller, after the older's terminals changed", () => {
  test("is handed a resize at its place in the replay, and an exit already reported", async () => {
    const world = holderWorld();
    const older = controller(world);
    const terminal = await spawnThrough(world, older);
    terminal.emit("one");
    older.say(encodeResize({ id: 1, ...WIDE }));
    terminal.emit("two");
    terminal.exit(EXITED_ZERO);
    terminal.endOutput();
    await nextTurn();
    const newer = controller(world);
    expect(kindsOf(newer.messages())).toEqual([
      "welcome",
      "terminal",
      "replayData",
      "replayResize",
      "replayData",
      "replayEnd",
      "heldEnd",
    ]);
    expect(newer.messages()[1]).toMatchObject({ exit: { code: 0, signal: undefined }, ...WIDE });
  });

  test("a frame half written when the older is superseded is finished before superseded, so it reads whole", () => {
    const world = holderWorld();
    const older = controller(world, 0);
    older.makeRoom(PART_OF_A_FRAME);
    controller(world);
    older.makeRoom(Number.MAX_SAFE_INTEGER);
    expect(kindsOf(older.messages())).toEqual(["welcome", "superseded"]);
  });
});

describe("detach", () => {
  test("ends the connection and keeps every terminal for the next controller", async () => {
    const world = holderWorld();
    const first = controller(world);
    await spawnThrough(world, first);
    first.say(encodeDetach());
    expect(first.isEnded).toBe(true);
    const next = controller(world);
    expect(kindsOf(next.messages())).toEqual(["welcome", "terminal", "replayEnd", "heldEnd"]);
  });

  test("a released terminal is not handed to the next controller", async () => {
    const world = holderWorld();
    const first = controller(world);
    await spawnThrough(world, first);
    first.say(encodeRelease({ id: 1 }));
    first.close();
    expect(kindsOf(controller(world).messages())).toEqual(["welcome", "heldEnd"]);
  });
});

describe("a slow controller", () => {
  test("stays connected when one terminal floods past its per-terminal cap, dropping only that terminal's oldest unread bytes", async () => {
    const world = holderWorld();
    const terminal = await spawnThrough(world, controller(world));
    const chunk = new Uint8Array(ONE_MIB);
    const stalled = connectPeer(world.server, 0);
    stalled.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
    for (let sent = 0; sent < FLOOD_MIB_COUNT; sent += 1) {
      terminal.emit(chunk);
    }
    expect(stalled.isDestroyed).toBe(false);
    const floodLogs = world.logger
      .lines()
      .filter((line): boolean => line.message === "a flooding terminal had unread output dropped");
    expect(floodLogs).toHaveLength(1);
    expect(floodLogs[0]?.fields).toMatchObject({ terminalId: 1 });
  });

  test("is not dropped for a hand-over it reads slowly, since the hand-over is made as it reads", async () => {
    const world = holderWorld();
    const first = controller(world);
    const terminal = await spawnThrough(world, first);
    terminal.emit(new Uint8Array(REPLAY_BYTES));
    const stalled = connectPeer(world.server, 0);
    stalled.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
    expect(stalled.isDestroyed).toBe(false);
    stalled.makeRoom(Number.MAX_SAFE_INTEGER);
    expect(kindsOf(stalled.messages())).toEqual([
      "welcome",
      "terminal",
      "replayData",
      "replayEnd",
      "heldEnd",
    ]);
  });
});

describe("frames of kinds the holder does not know", () => {
  test("are read past", () => {
    const world = holderWorld();
    const peer = controller(world);
    const unknown = encodeRawFrame({ kind: HOLDER_FRAME_KIND.waitObserved + 1, payload: new Uint8Array() });
    peer.say(unknown);
    expect(peer.isDestroyed).toBe(false);
    expect(kindsOf(peer.messages())).toEqual(["welcome", "heldEnd"]);
  });
});
