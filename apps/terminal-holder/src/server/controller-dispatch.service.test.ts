import { describe, expect, test } from "bun:test";
import {
  encodeCheckpoint,
  encodeHello,
  encodeRelease,
  encodeSignal,
  encodeSpawn,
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
/** Room a small spawn frame has beside its tag, and the `terminal` frame, with its wider fields, has not. */
const HAND_OVER_HEADROOM = 160;
const TAG_LENGTH_PAST_HAND_OVER: number = MAX_HOLDER_FRAME_BYTES - HAND_OVER_HEADROOM;
const KILLED = { code: undefined, signal: "SIGKILL" };
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

describe("refused spawns", () => {
  test("bad arguments, an unreturnable tag and launch failure each answer only their own request", async () => {
    const world = holderWorld();
    const peer = controller(world);
    peer.say(encodeSpawn({ ...SPAWN, argv: [] }));
    expect(peer.messages().at(-1)).toMatchObject({
      kind: "spawnFailed",
      request: SPAWN.request,
      reason: expect.stringContaining("argv"),
    });
    expect(world.launcher.launched).toEqual([]);
    const tag = "t".repeat(TAG_LENGTH_PAST_HAND_OVER);
    peer.say(
      encodeSpawn({
        ...SPAWN,
        request: SECOND_REQUEST,
        argv: ["a"],
        env: {},
        cwd: "/",
        terminalName: "x",
        tag,
      }),
    );
    expect(peer.messages().at(-1)).toMatchObject({
      kind: "spawnFailed",
      request: SECOND_REQUEST,
      reason: expect.stringContaining("tag"),
    });
    expect(world.launcher.launched).toEqual([]);
    world.launcher.refuseNext("no such file or directory");
    peer.say(encodeSpawn({ ...SPAWN, request: SECOND_REQUEST + 1 }));
    await nextTurn();
    expect(peer.messages().at(-1)).toEqual({
      kind: "spawnFailed",
      request: SECOND_REQUEST + 1,
      reason: "no such file or directory",
    });
    expect(world.table.snapshot()).toEqual([]);
    expect(peer.isDestroyed).toBe(false);
  });
});

describe("requests for a held terminal", () => {
  test("a checkpoint retires drawn bytes but the final output after a signal still precedes exit", async () => {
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
    peer.say(encodeSignal({ id: 1, signal: "SIGKILL" }));
    await nextTurn();
    terminal.emit("last words");
    terminal.endOutput();
    expect(world.table.snapshot()[0]?.replay.screen).toEqual(textEncoder.encode("screen"));
    expect(peer.messages().slice(-2)).toEqual([
      { kind: "data", id: 1, bytes: textEncoder.encode("last words") },
      { kind: "exited", id: 1, ...KILLED },
    ]);
  });
});

describe("frames the holder does not act on", () => {
  test("the controller can still spawn after ignored, unreadable and refused frames", async () => {
    const world = holderWorld();
    const peer = controller(world);
    const unknown = encodeRawFrame({ kind: HOLDER_FRAME_KIND.waitObserved + 1, payload: new Uint8Array() });
    peer.say(unknown);
    peer.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
    expect(kindsOf(peer.messages())).toEqual(["welcome", "heldEnd"]);
    expect(peer.isDestroyed).toBe(false);

    const notJson = encodeRawFrame({ kind: HOLDER_FRAME_KIND.resize, payload: textEncoder.encode("{") });
    peer.say(notJson);
    expect(world.logger.lines().at(-1)).toMatchObject({ message: "a controller frame could not be read" });
    peer.say(encodeRelease({ id: UNHELD_ID }));
    expect(world.logger.lines().at(-1)).toMatchObject({
      message: "a controller request was refused",
      fields: { kind: "release", reason: `no terminal ${UNHELD_ID} is held` },
    });
    expect(peer.isDestroyed).toBe(false);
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
});
