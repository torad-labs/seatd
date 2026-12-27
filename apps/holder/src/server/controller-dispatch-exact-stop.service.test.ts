import { describe, expect, test } from "bun:test";
import { encodeStopExact } from "@seatd/holder-protocol/holder-encoders";
import { EXACT_STOP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import { controllerOffering, holderWorld, nextTurn, SPAWN, spawnThrough } from "./_holder-server-world.ts";
import type { MemoryPeer } from "./_memory-transport.ts";

/* What the holder does with `stopExact`: it answers `stopAnswered` once, delivered only for a kill it saw land. */

const STOP_REQUEST = 41;
const EXIT_GRACE_MS = 250;
const KILLED = { code: undefined, signal: "SIGKILL" };

/** Lets a stop that awaits its launcher reach its answer. */
async function afterAnswers(): Promise<void> {
  await new Promise<void>((resolve: () => void): void => {
    setTimeout(resolve, 0);
  });
}

function stopAnswers(peer: MemoryPeer): readonly unknown[] {
  return peer.messages().filter((message) => message.kind === "stopAnswered");
}

function answer(request: number, id: number, isDelivered: boolean): unknown {
  return { kind: "stopAnswered", request, id, isDelivered };
}

async function stop(peer: MemoryPeer, id: number, request = STOP_REQUEST): Promise<void> {
  peer.say(encodeStopExact({ request, id }));
  await afterAnswers();
}

describe("an exact stop the holder delivers", () => {
  test("only the first stop reaches its terminal; a sibling and the controller remain usable", async () => {
    const world = holderWorld();
    const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
    const terminal = await spawnThrough(world, peer);
    const other = await spawnThrough(world, peer, { request: SPAWN.request + 1 });
    await stop(peer, 1);
    expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, 1, true)]);
    expect(terminal.exactStops).toBe(1);
    await nextTurn();
    world.clock.advance(EXIT_GRACE_MS);
    expect(peer.messages().at(-1)).toEqual({ kind: "exited", id: 1, ...KILLED });
    await stop(peer, 1, STOP_REQUEST + 1);
    expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, 1, true), answer(STOP_REQUEST + 1, 1, false)]);
    expect(other.isEnded).toBe(false);
    expect(other.exactStops).toBe(0);
    expect(peer.isDestroyed).toBe(false);
  });
});

describe("an exact stop the holder does not deliver", () => {
  test("an unsupported or failed exact stop never falls back to a numbered signal", async () => {
    for (const exactStop of ["unsupported", "refuses", "throws", "rejects"] as const) {
      const world = holderWorld({ exactStop });
      const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
      const terminal = await spawnThrough(world, peer);
      await stop(peer, 1);
      expect(stopAnswers(peer), exactStop).toEqual([answer(STOP_REQUEST, 1, false)]);
      expect(terminal.signals, exactStop).toEqual([]);
      expect(terminal.isEnded, exactStop).toBe(false);
    }
  });
});

describe("an exact stop on a connection without the capability", () => {
  test("either peer omitting the capability refuses exact Stop and keeps the child running", async () => {
    for (const [missing, options, offered] of [
      ["holder", { capabilities: [] }, [EXACT_STOP_CAPABILITY]],
      ["controller", {}, []],
    ] as const) {
      const world = holderWorld(options);
      const peer = controllerOffering(world, offered);
      const terminal = await spawnThrough(world, peer);
      await stop(peer, 1);
      expect(stopAnswers(peer), missing).toEqual([answer(STOP_REQUEST, 1, false)]);
      expect(terminal.exactStops, missing).toBe(0);
      expect(terminal.isEnded, missing).toBe(false);
    }
  });
});
