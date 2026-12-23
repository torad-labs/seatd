import { describe, expect, test } from "bun:test";
import { encodeHello, encodeSpawn } from "@seatd/holder-protocol/holder-encoders";
import { HOLDER_PROTOCOL_VERSION } from "@seatd/holder-protocol/holder-protocol";
import {
  controller,
  holderWorld,
  kindsOf,
  nextTurn,
  SPAWN,
  spawnThrough,
  TOKEN,
} from "./_holder-server-world.ts";
import { connectPeer } from "./_memory-transport.ts";
import { stopHolder } from "./holder-stop.service.ts";

/* Doc 20 section 3: the holder's stop, over memory terminals and a memory socket. */

const KILL_AFTER_MS = 10_000;
const KILLED_GRACE_MS = 2000;
/** Enough turns for each phase of the stop to settle on the promise a timer or an exit gave it. */
const SETTLE_TURNS = 10;
const LEFT_BEHIND = "processes still ran after SIGKILL, and are left behind";
const SECOND_REQUEST = 2;
/** `stopping`, then each terminal's `exited`. */
const STOP_FRAMES = 3;
const HUNG_UP = { code: undefined, signal: "SIGHUP" };
const KILLED = { code: undefined, signal: "SIGKILL" };

async function settledTurns(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await nextTurn();
  }
}

describe("stopping", () => {
  test("tells the controller, closes every terminal, reports each exit, and ends the connection", async () => {
    const world = holderWorld();
    const peer = controller(world);
    await spawnThrough(world, peer);
    await spawnThrough(world, peer, { request: SECOND_REQUEST });
    await stopHolder(world);
    expect(peer.messages().slice(-STOP_FRAMES)).toEqual([
      { kind: "stopping", deadlineMs: KILL_AFTER_MS },
      { kind: "exited", id: 1, ...HUNG_UP },
      { kind: "exited", id: 2, ...HUNG_UP },
    ]);
    expect(peer.isEnded).toBe(true);
    expect(world.launcher.launched.every((terminal): boolean => terminal.isClosed)).toBe(true);
  });

  test("a late controller inherits the stop, cannot spawn and sees the SIGKILL at the original deadline", async () => {
    const world = holderWorld({ isHangupIgnored: true });
    const peer = controller(world);
    const terminal = await spawnThrough(world, peer);
    const stopped = stopHolder(world);
    world.clock.advance(KILL_AFTER_MS - 1);
    await nextTurn();
    expect(terminal.isClosed).toBe(true);
    expect(terminal.signals).toEqual([]);
    expect(peer.messages().at(-1)).toEqual({ kind: "stopping", deadlineMs: KILL_AFTER_MS });
    const late = connectPeer(world.server);
    late.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
    expect(kindsOf(late.messages())).toEqual(["welcome", "terminal", "replayEnd", "heldEnd", "stopping"]);
    late.say(encodeSpawn({ ...SPAWN, request: SECOND_REQUEST }));
    await nextTurn();
    expect(late.messages().at(-1)).toMatchObject({
      kind: "spawnFailed",
      request: SECOND_REQUEST,
      reason: expect.stringContaining("stopping"),
    });
    expect(world.table.snapshot()).toHaveLength(1);
    world.clock.advance(1);
    await stopped;
    expect(terminal.signals).toEqual(["SIGKILL"]);
    expect(late.messages().at(-1)).toEqual({ kind: "exited", id: 1, ...KILLED });
    expect(late.isEnded).toBe(true);
    expect(peer.isEnded).toBe(true);
  });
});

describe("stopping, after SIGKILL", () => {
  test("says nothing of a process left behind when SIGKILL ended every process", async () => {
    const world = holderWorld({ isHangupIgnored: true });
    await spawnThrough(world, controller(world));
    const stopped = stopHolder(world);
    await nextTurn();
    world.clock.advance(KILL_AFTER_MS);
    await stopped;
    expect(world.logger.errors()).toEqual([]);
  });

  test("a process that outlives SIGKILL is left behind: the stop gives it 2 s, says so, and still ends the connection", async () => {
    const world = holderWorld({ isHangupIgnored: true, isKillIgnored: true });
    const peer = controller(world);
    const terminal = await spawnThrough(world, peer);
    const stopped = stopHolder(world);
    await settledTurns();
    world.clock.advance(KILL_AFTER_MS);
    await settledTurns();
    expect(terminal.signals).toEqual(["SIGKILL"]);
    expect(world.logger.errors()).toEqual([]);
    world.clock.advance(KILLED_GRACE_MS);
    await stopped;
    expect(world.logger.errors()).toEqual([LEFT_BEHIND]);
    expect(kindsOf(peer.messages())).not.toContain("exited");
    expect(peer.isEnded).toBe(true);
  });
});
