import { describe, expect, test } from "bun:test";
import { encodeHello, encodeSpawn } from "@seatd/holder-protocol/holder-encoders";
import type { HolderMessage } from "@seatd/holder-protocol/holder-messages.types";
import { HOLDER_PROTOCOL_VERSION } from "@seatd/holder-protocol/holder-protocol";
import {
  controller,
  type HolderWorld,
  holderWorld,
  nextTurn,
  SPAWN,
  spawnThrough,
  TOKEN,
} from "./_holder-server-world.ts";
import { connectPeer, type MemoryPeer, UNLIMITED_ROOM } from "./_memory-transport.ts";

/* Astra #4: per-terminal flood isolation, fair round-robin draining, control priority, and bounded cleanup. */

const SMALL_TERMINAL_CAP_BYTES = 256;
const SMALL_QUANTUM_BYTES = 64;
const SMALL_DRAIN_STEP_BYTES = 128;
const FLOOD_CHUNK_COUNT = 40;
const FLOOD_PAYLOAD_BYTES = 48;
const SECOND_REQUEST = 2;
const THIRD_REQUEST = 3;
const THIRD_TERMINAL_ID = 3;
const EXITED_ZERO = { code: 0, signal: undefined };
const textDecoder = new TextDecoder();

function liveDataOf(messages: readonly HolderMessage[], id: number): string {
  return messages
    .filter(
      (message: HolderMessage): message is Extract<HolderMessage, { readonly kind: "data" }> =>
        message.kind === "data" && message.id === id,
    )
    .map((message): string => textDecoder.decode(message.bytes))
    .join("");
}

function liveDataBytesOf(messages: readonly HolderMessage[], id: number): number {
  return messages
    .filter(
      (message: HolderMessage): message is Extract<HolderMessage, { readonly kind: "data" }> =>
        message.kind === "data" && message.id === id,
    )
    .reduce((total: number, message): number => total + message.bytes.byteLength, 0);
}

function floodPayload(index: number): string {
  const label = `chunk-${String(index).padStart(2, "0")}:`;
  return label.padEnd(FLOOD_PAYLOAD_BYTES, "x");
}

function connectBackpressuredAfterHandover(world: HolderWorld): {
  readonly peer: MemoryPeer;
  readonly handoverCount: number;
} {
  const probe = connectPeer(world.server, UNLIMITED_ROOM);
  probe.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
  const handoverBytes = probe.writtenBytes();
  const handoverCount = probe.messages().length;
  const peer = connectPeer(world.server, handoverBytes);
  peer.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
  return { peer, handoverCount };
}

describe("per-terminal flood isolation", () => {
  test("drops only the flooding terminal's oldest unread bytes while keeping newest output and the connection up", async () => {
    const world = holderWorld({
      maxTerminalUnsentBytes: SMALL_TERMINAL_CAP_BYTES,
      roundRobinQuantumBytes: SMALL_QUANTUM_BYTES,
    });
    const setup = controller(world);
    const flooding = await spawnThrough(world, setup, { request: 1 });
    const healthy = await spawnThrough(world, setup, { request: SECOND_REQUEST });
    const stalled = connectPeer(world.server, 0);
    stalled.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
    healthy.emit("healthy-before");
    for (let index = 0; index < FLOOD_CHUNK_COUNT; index += 1) {
      flooding.emit(floodPayload(index));
    }
    healthy.emit("healthy-after");

    expect(stalled.isDestroyed).toBe(false);
    const warnings = world.logger
      .lines()
      .filter((line): boolean => line.message === "a flooding terminal had unread output dropped");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toMatchObject({ terminalId: 1 });
    expect(Number(warnings[0]?.fields?.droppedBytes)).toBeGreaterThan(0);

    stalled.makeRoom(UNLIMITED_ROOM);
    const messages = stalled.messages();
    expect(liveDataOf(messages, 2)).toBe("healthy-beforehealthy-after");
    const deliveredFlood = liveDataOf(messages, 1);
    expect(deliveredFlood).not.toContain("chunk-00:");
    expect(deliveredFlood).toContain(`chunk-${FLOOD_CHUNK_COUNT - 1}:`);
    expect(liveDataBytesOf(messages, 1)).toBeLessThanOrEqual(SMALL_TERMINAL_CAP_BYTES);
  });
});

describe("fair round-robin and control-frame priority under backpressure", () => {
  test("delivers control frames (spawned, exited) and healthy live output without waiting behind a flooding terminal", async () => {
    const world = holderWorld({
      maxTerminalUnsentBytes: SMALL_TERMINAL_CAP_BYTES,
      roundRobinQuantumBytes: SMALL_QUANTUM_BYTES,
    });
    const setup = controller(world);
    const flooding = await spawnThrough(world, setup, { request: 1 });
    const healthy = await spawnThrough(world, setup, { request: SECOND_REQUEST });
    const { peer: active, handoverCount } = connectBackpressuredAfterHandover(world);

    for (let index = 0; index < FLOOD_CHUNK_COUNT; index += 1) {
      flooding.emit(floodPayload(index));
    }
    healthy.emit("interactive-ping");
    active.say(encodeSpawn({ ...SPAWN, request: THIRD_REQUEST }));
    await nextTurn();
    const third = world.launcher.launched.at(-1);
    if (third === undefined) {
      throw new Error("third spawn launched nothing");
    }
    third.exit(EXITED_ZERO);
    third.endOutput();
    await nextTurn();

    active.makeRoom(SMALL_DRAIN_STEP_BYTES);
    const afterFirstStep = active.messages().slice(handoverCount);
    const firstSpawnedAt = afterFirstStep.findIndex(
      (message: HolderMessage): boolean => message.kind === "spawned" && message.request === THIRD_REQUEST,
    );
    const firstExitedAt = afterFirstStep.findIndex(
      (message: HolderMessage): boolean => message.kind === "exited" && message.id === THIRD_TERMINAL_ID,
    );
    expect(firstSpawnedAt).toBeGreaterThanOrEqual(0);
    expect(firstExitedAt).toBeGreaterThan(firstSpawnedAt);

    active.makeRoom(SMALL_DRAIN_STEP_BYTES);
    const afterSecondStep = active.messages().slice(handoverCount);
    expect(liveDataOf(afterSecondStep, 2)).toBe("interactive-ping");
    const firstHealthyAt = afterSecondStep.findIndex(
      (message: HolderMessage): boolean => message.kind === "data" && message.id === 2,
    );
    const floodFramesBeforeHealthy = afterSecondStep
      .slice(0, firstHealthyAt)
      .filter((message: HolderMessage): boolean => message.kind === "data" && message.id === 1);
    expect(floodFramesBeforeHealthy.length).toBeLessThanOrEqual(1);
    expect(active.isDestroyed).toBe(false);
  });
});

describe("cleanup on terminal exit and controller disconnect", () => {
  test("drops a flooding terminal's pending queue on exit and delivers exited cleanly with no trailing data", async () => {
    const world = holderWorld({
      maxTerminalUnsentBytes: SMALL_TERMINAL_CAP_BYTES,
      roundRobinQuantumBytes: SMALL_QUANTUM_BYTES,
    });
    const setup = controller(world);
    const flooding = await spawnThrough(world, setup, { request: 1 });
    const { peer: stalled, handoverCount } = connectBackpressuredAfterHandover(world);

    for (let index = 0; index < FLOOD_CHUNK_COUNT; index += 1) {
      flooding.emit(floodPayload(index));
    }
    flooding.exit(EXITED_ZERO);
    flooding.endOutput();
    await nextTurn();

    stalled.makeRoom(UNLIMITED_ROOM);
    expect(stalled.messages().slice(handoverCount)).toEqual([
      { kind: "exited", id: 1, code: 0, signal: undefined },
    ]);
  });

  test("settles flushed() immediately when a backpressured controller disconnects", async () => {
    const world = holderWorld({
      maxTerminalUnsentBytes: SMALL_TERMINAL_CAP_BYTES,
      roundRobinQuantumBytes: SMALL_QUANTUM_BYTES,
    });
    const setup = controller(world);
    const flooding = await spawnThrough(world, setup, { request: 1 });
    const stalled = connectPeer(world.server, 0);
    stalled.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
    for (let index = 0; index < FLOOD_CHUNK_COUNT; index += 1) {
      flooding.emit(floodPayload(index));
    }
    const flushed = world.server.flushed();
    stalled.close();
    await flushed;
    expect(stalled.isDestroyed).toBe(false);
  });
});

describe("a healthy terminal that exits under backpressure", () => {
  test("a healthy terminal's last output, still unsent under backpressure when it exits, goes ahead of exited", async () => {
    const world = holderWorld({
      maxTerminalUnsentBytes: SMALL_TERMINAL_CAP_BYTES,
      roundRobinQuantumBytes: SMALL_QUANTUM_BYTES,
    });
    const setup = controller(world);
    const healthy = await spawnThrough(world, setup, { request: 1 });
    const { peer: stalled, handoverCount } = connectBackpressuredAfterHandover(world);

    healthy.emit("last ");
    healthy.emit("words");
    healthy.exit(EXITED_ZERO);
    healthy.endOutput();
    await nextTurn();

    stalled.makeRoom(UNLIMITED_ROOM);
    const delivered = stalled.messages().slice(handoverCount);
    expect(liveDataOf(delivered, 1)).toBe("last words");
    expect(delivered.at(-1)).toEqual({ kind: "exited", id: 1, code: 0, signal: undefined });
  });
});
