import { describe, expect, test } from "bun:test";
import {
  encodeCheckpoint,
  encodeHello,
  encodeRelease,
  encodeResize,
  encodeSignal,
  encodeSpawn,
  encodeWrite,
} from "@seatd/holder-protocol/holder-encoders";
import { encodeRawFrame } from "@seatd/holder-protocol/holder-frames";
import {
  HOLDER_FRAME_KIND,
  HOLDER_PROTOCOL_VERSION,
  MAX_HOLDER_FRAME_BYTES,
} from "@seatd/holder-protocol/holder-protocol";
import {
  controller,
  holderWorld,
  kindsOf,
  nextTurn,
  SPAWN,
  spawnThrough,
  TOKEN,
} from "./_holder-server-world.ts";

/* Doc 20 section 4: what the holder does with each frame its controller sends. */

const SECOND_REQUEST = 2;
const UNHELD_ID = 7;
const RESIZED = { cols: 100, rows: 30 };
/** Room a small spawn frame has beside its tag, and the `terminal` frame, with its wider fields, has not. */
const HAND_OVER_HEADROOM = 160;
const TAG_LENGTH_PAST_HAND_OVER: number = MAX_HOLDER_FRAME_BYTES - HAND_OVER_HEADROOM;
const KILLED = { code: undefined, signal: "SIGKILL" };
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

describe("spawn", () => {
  test("starts the process as asked and answers spawned with the request, the id and the pid", async () => {
    const world = holderWorld();
    const peer = controller(world);
    const terminal = await spawnThrough(world, peer, { request: SECOND_REQUEST });
    expect(terminal.spec).toMatchObject({
      argv: SPAWN.argv,
      cwd: SPAWN.cwd,
      env: SPAWN.env,
      size: { cols: SPAWN.cols, rows: SPAWN.rows },
      terminalName: SPAWN.terminalName,
    });
    expect(peer.messages().at(-1)).toEqual({
      kind: "spawned",
      request: SECOND_REQUEST,
      id: 1,
      pid: terminal.pid,
    });
  });

  test("a spawn the system refuses answers spawnFailed with its reason and starts nothing", async () => {
    const world = holderWorld();
    const peer = controller(world);
    world.launcher.refuseNext("no such file or directory");
    peer.say(encodeSpawn(SPAWN));
    await nextTurn();
    expect(peer.messages().at(-1)).toEqual({
      kind: "spawnFailed",
      request: SPAWN.request,
      reason: "no such file or directory",
    });
    expect(world.table.snapshot()).toEqual([]);
  });

  test("a spawn that does not read but names its request answers spawnFailed", () => {
    const world = holderWorld();
    const peer = controller(world);
    peer.say(encodeSpawn({ ...SPAWN, argv: [] }));
    expect(peer.messages().at(-1)).toMatchObject({
      kind: "spawnFailed",
      request: SPAWN.request,
      reason: expect.stringContaining("argv"),
    });
    expect(world.launcher.launched).toEqual([]);
  });

  test("a tag too large to hand back answers spawnFailed", () => {
    const world = holderWorld();
    const peer = controller(world);
    const tag = "t".repeat(TAG_LENGTH_PAST_HAND_OVER);
    peer.say(encodeSpawn({ ...SPAWN, argv: ["a"], env: {}, cwd: "/", terminalName: "x", tag }));
    expect(peer.messages().at(-1)).toMatchObject({
      kind: "spawnFailed",
      reason: expect.stringContaining("tag"),
    });
    expect(world.launcher.launched).toEqual([]);
  });
});

describe("requests for a held terminal", () => {
  test("a write, a resize and a signal reach the terminal", async () => {
    const world = holderWorld();
    const peer = controller(world);
    const terminal = await spawnThrough(world, peer);
    peer.say(encodeWrite({ id: 1, bytes: textEncoder.encode("ls\r") }));
    peer.say(encodeResize({ id: 1, ...RESIZED }));
    peer.say(encodeSignal({ id: 1, signal: "SIGINT" }));
    expect(terminal.written.map((bytes: Uint8Array): string => textDecoder.decode(bytes))).toEqual(["ls\r"]);
    expect(terminal.sizes).toEqual([RESIZED]);
    expect(terminal.signals).toEqual(["SIGINT"]);
  });

  test("the output and the exit come in the order they happened, data before its exited", async () => {
    const world = holderWorld();
    const peer = controller(world);
    const terminal = await spawnThrough(world, peer);
    peer.say(encodeSignal({ id: 1, signal: "SIGKILL" }));
    await nextTurn();
    terminal.emit("last words");
    terminal.endOutput();
    expect(kindsOf(peer.messages()).slice(-2)).toEqual(["data", "exited"]);
    expect(peer.messages().at(-1)).toEqual({ kind: "exited", id: 1, ...KILLED });
  });

  test("a checkpoint replaces the replay up to its offset", async () => {
    const world = holderWorld();
    const peer = controller(world);
    const terminal = await spawnThrough(world, peer);
    terminal.emit("drawn");
    peer.say(
      encodeCheckpoint({
        id: 1,
        offset: "drawn".length,
        cols: 80,
        rows: 24,
        screen: textEncoder.encode("screen"),
      }),
    );
    const replay = world.table.snapshot()[0]?.replay;
    expect(textDecoder.decode(replay?.screen)).toBe("screen");
    expect(replay?.entries).toEqual([]);
  });
});

describe("frames the holder does not act on", () => {
  test("a request for a terminal the holder does not hold is logged, and the connection goes on", () => {
    const world = holderWorld();
    const peer = controller(world);
    peer.say(encodeRelease({ id: UNHELD_ID }));
    expect(world.logger.lines().at(-1)).toMatchObject({ message: "a controller request was refused" });
    expect(peer.isDestroyed).toBe(false);
  });

  test("a frame that does not read is logged and read past", () => {
    const world = holderWorld();
    const peer = controller(world);
    const notJson = encodeRawFrame({ kind: HOLDER_FRAME_KIND.resize, payload: textEncoder.encode("{") });
    peer.say(notJson);
    expect(world.logger.lines().at(-1)).toMatchObject({ message: "a controller frame could not be read" });
    expect(peer.isDestroyed).toBe(false);
  });

  test("a second hello is read past", () => {
    const world = holderWorld();
    const peer = controller(world);
    peer.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
    expect(kindsOf(peer.messages())).toEqual(["welcome", "heldEnd"]);
  });
});
