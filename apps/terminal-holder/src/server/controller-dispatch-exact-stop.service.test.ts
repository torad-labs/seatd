import { describe, expect, test } from "bun:test";
import { encodeStopExact } from "@seatd/holder-protocol/holder-encoders";
import { EXACT_STOP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import {
  controller,
  controllerOffering,
  holderWorld,
  nextTurn,
  SPAWN,
  spawnThrough,
} from "./_holder-server-world.ts";
import type { MemoryPeer } from "./_memory-transport.ts";

/* What the holder does with `stopExact`: it answers `stopAnswered` once, delivered only for a kill it saw land. */

const STOP_REQUEST = 41;
const UNHELD_ID = 7;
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
  test("kills the process the terminal holds and answers delivered with the request and the id", async () => {
    const world = holderWorld();
    const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
    const terminal = await spawnThrough(world, peer);
    await stop(peer, 1);
    expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, 1, true)]);
    expect(terminal.exactStops).toBe(1);
    await nextTurn();
    world.clock.advance(EXIT_GRACE_MS);
    expect(peer.messages().at(-1)).toEqual({ kind: "exited", id: 1, ...KILLED });
  });

  test("a second stop of the same terminal is answered not delivered, since its process has ended", async () => {
    const world = holderWorld();
    const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
    await spawnThrough(world, peer);
    await stop(peer, 1);
    await stop(peer, 1, STOP_REQUEST + 1);
    expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, 1, true), answer(STOP_REQUEST + 1, 1, false)]);
  });

  test("does not disturb the connection or the other terminals", async () => {
    const world = holderWorld();
    const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
    await spawnThrough(world, peer);
    const other = await spawnThrough(world, peer, { request: SPAWN.request + 1 });
    await stop(peer, 1);
    expect(other.exactStops).toBe(0);
    expect(other.isEnded).toBe(false);
    expect(peer.isDestroyed).toBe(false);
  });
});

describe("an exact stop the holder does not deliver", () => {
  test("for a terminal it does not hold, answers not delivered and touches nothing", async () => {
    const world = holderWorld();
    const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
    const terminal = await spawnThrough(world, peer);
    await stop(peer, UNHELD_ID);
    expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, UNHELD_ID, false)]);
    expect(terminal.exactStops).toBe(0);
  });

  test("once the process has ended, answers not delivered and sends it nothing", async () => {
    const world = holderWorld();
    const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
    const terminal = await spawnThrough(world, peer);
    terminal.exit({ code: 0, signal: undefined });
    await nextTurn();
    await stop(peer, 1);
    expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, 1, false)]);
    expect(terminal.exactStops).toBe(0);
    expect(terminal.signals).toEqual([]);
  });

  test.each(["unsupported", "refuses", "throws", "rejects"] as const)(
    "answers not delivered when the launcher %s, sends no signal by number, and leaves the process running",
    async (exactStop) => {
      const world = holderWorld({ exactStop });
      const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
      const terminal = await spawnThrough(world, peer);
      await stop(peer, 1);
      expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, 1, false)]);
      expect(terminal.signals).toEqual([]);
      expect(terminal.isEnded).toBe(false);
    },
  );
});

describe("an exact stop on a connection without the capability", () => {
  test("from a controller that did not offer it, is answered not delivered and kills nothing", async () => {
    const world = holderWorld();
    const peer = controller(world);
    const terminal = await spawnThrough(world, peer);
    await stop(peer, 1);
    expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, 1, false)]);
    expect(terminal.exactStops).toBe(0);
    expect(terminal.isEnded).toBe(false);
  });

  test("to a holder that does not advertise it, is answered not delivered although the controller offered it", async () => {
    const world = holderWorld({ capabilities: [] });
    const peer = controllerOffering(world, [EXACT_STOP_CAPABILITY]);
    const terminal = await spawnThrough(world, peer);
    await stop(peer, 1);
    expect(stopAnswers(peer)).toEqual([answer(STOP_REQUEST, 1, false)]);
    expect(terminal.exactStops).toBe(0);
  });
});
