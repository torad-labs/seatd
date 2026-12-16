import { describe, expect, test } from "bun:test";
import {
  type EncodedFrame,
  encodeCheckpoint,
  encodeHello,
  encodeSpawn,
} from "@seatd/holder-protocol/holder-encoders";
import type { HolderMessage } from "@seatd/holder-protocol/holder-messages.types";
import { HOLDER_PROTOCOL_VERSION, OUTPUT_GAP_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import {
  controller,
  type HolderWorld,
  holderWorld,
  nextTurn,
  REPLAY_BYTES,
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

function replay(peer: MemoryPeer): string {
  return peer
    .messages()
    .filter((message) => message.kind === "replayData")
    .map((message) => textDecoder.decode(message.bytes))
    .join("");
}

function checkpoint(text: string): EncodedFrame {
  return encodeCheckpoint({
    id: 1,
    offset: text.length,
    cols: 80,
    rows: 24,
    screen: new TextEncoder().encode(text.toUpperCase()),
  });
}

test.each([
  { capabilities: [], expected: ["data"] },
  { capabilities: [OUTPUT_GAP_CAPABILITY], expected: ["outputGap", "data"] },
])(
  "a controller missing output cannot replace the intact replay ($capabilities)",
  async ({ capabilities, expected }) => {
    const world = holderWorld({ maxTerminalUnsentBytes: SMALL_QUANTUM_BYTES });
    const term = await spawnThrough(world, controller(world));
    const stalled = connectPeer(world.server, 0);
    stalled.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities }));
    const chunks = ["a", "b", "c", "d"].map((value) => value.repeat(FLOOD_PAYLOAD_BYTES));
    for (const chunk of chunks) {
      term.emit(chunk);
    }
    stalled.makeRoom(UNLIMITED_ROOM);
    const received = liveDataOf(stalled.messages(), 1);
    expect(received).toBe("d".repeat(FLOOD_PAYLOAD_BYTES));
    const kinds = stalled.messages().map((message) => message.kind);
    expect(kinds.slice(kinds.indexOf("heldEnd") + 1)).toEqual([...expected]);
    stalled.say(checkpoint(received));
    const next = controller(world);
    expect(replay(next)).toBe(chunks.join(""));
    next.say(checkpoint(chunks.join("")));
    expect(replay(controller(world))).toBe(chunks.join("").toUpperCase());
  },
);

test("a truncated handover cannot be certified complete by checkpointing its surviving suffix", async () => {
  const world = holderWorld();
  const term = await spawnThrough(world, controller(world));
  const text = "r".repeat(REPLAY_BYTES + 1);
  term.emit(text);
  const next = controller(world);
  expect(replay(next)).toHaveLength(REPLAY_BYTES);
  next.say(checkpoint(text));
  const last = controller(world);
  expect(last.messages().find((message) => message.kind === "terminal")?.replay.isTruncated).toBe(true);
  expect(replay(last)).toBe(text.slice(1));
});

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
    expect(new TextEncoder().encode(deliveredFlood).byteLength).toBeLessThanOrEqual(SMALL_TERMINAL_CAP_BYTES);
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
    const stalled = connectPeer(world.server, 0);
    stalled.say(
      encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [OUTPUT_GAP_CAPABILITY] }),
    );

    for (let index = 0; index < FLOOD_CHUNK_COUNT; index += 1) {
      flooding.emit(floodPayload(index));
    }
    flooding.exit(EXITED_ZERO);
    flooding.endOutput();
    await nextTurn();

    stalled.makeRoom(UNLIMITED_ROOM);
    const frames = stalled.messages();
    const after = frames.findIndex((frame) => frame.kind === "heldEnd") + 1;
    expect(frames.slice(after)).toEqual([
      { kind: "outputGap", id: 1 },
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
  test("a retained 80 KiB tail is not discarded at the old 64 KiB threshold", async () => {
    const world = holderWorld();
    const setup = controller(world);
    const term = await spawnThrough(world, setup);
    const other = await spawnThrough(world, setup, { request: SECOND_REQUEST });
    const { peer, handoverCount } = connectBackpressuredAfterHandover(world);
    const chunkBytes = 16_384;
    const chunks = ["a", "b", "c", "d", "e"].map((value) => value.repeat(chunkBytes));
    for (const chunk of chunks) {
      term.emit(chunk);
    }
    other.emit("interactive");
    term.exit(EXITED_ZERO);
    term.endOutput();
    await nextTurn();
    peer.makeRoom(UNLIMITED_ROOM);
    const tail = peer.messages().slice(handoverCount);
    expect(liveDataOf(tail, 1) === chunks.join("")).toBe(true);
    const ping = tail.findIndex((frame) => frame.kind === "data" && frame.id === 2);
    expect(ping).toBeGreaterThan(0);
    expect(ping).toBeLessThan(chunks.length);
    expect(tail.at(-1)?.kind).toBe("exited");
  });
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
