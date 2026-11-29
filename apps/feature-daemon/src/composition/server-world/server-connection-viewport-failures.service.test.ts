import { describe, expect, test } from "bun:test";
import type { InboundMessage } from "@seatd/protocol/messages.types";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  ANSWERS_AS_HOST,
  attachAckOf,
  drainTransport,
  eventsRead,
  joinedOutput,
  leadingResponse,
  onlyEvent,
  outputChunk,
  type Peer,
  probeConnection,
  settled,
  stallTransport,
  untilUnread,
} from "./_connection-peer.ts";
import {
  hostPeer,
  LEASE_OVERRUN_MS,
  liveSeat,
  NEARLY_IDLE_MS,
  printed,
  type SeatProcess,
  startedWorld,
  viewportPeer,
  type World,
} from "./_connection-world.ts";

// How many frames an observer queue holds, and so how many a stalled client lets pile up.
const OBSERVER_QUEUE_FRAMES = 256;
// Writes a stalled client takes nothing of, enough that the whole queue fills behind them.
const STALLED_WRITES = 600;
// A write that takes more than any frame holds.
const ROOMY_TAKE_BYTES = 1_000_000;
const RESYNC_STALLED_WRITES = 100;
// The seat prints a new step each turn.
const BLOCKED_TURNS = 300;
const STEP_DIGITS = 3;

const stepText = (turn: number): string => `step ${String(turn).padStart(STEP_DIGITS, "0")}`;

/** A seat at `size` whose every row is full of printed, styled cells. */
async function denseSeat(
  world: World,
  size: { readonly cols: number; readonly rows: number },
): Promise<SeatName> {
  const { seat, process } = await liveSeat(world, "agent-1");
  if (!world.features.seats.resize(seat, size).ok) {
    throw new Error(`${seat} could not grow to ${size.cols}x${size.rows}`);
  }
  world.features.engines.styleAlternateCells();
  await printed(process, Array.from({ length: size.rows }, () => "x".repeat(size.cols)).join("\r\n"));
  return seat;
}

/** A viewport whose client stopped reading while the seat printed a new step each turn. */
async function blockedViewport(): Promise<{
  readonly world: World;
  readonly peer: Peer;
  readonly process: SeatProcess;
}> {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const { peer } = await viewportPeer(world, seat);
  stallTransport(peer, STALLED_WRITES);
  for (let turn = 0; turn < BLOCKED_TURNS; turn += 1) {
    await printed(process, `\r${stepText(turn)}`);
  }
  return { world, peer, process };
}

/** The frames that show the newest step. */
function framesShowingNewest(messages: InboundMessage[]): number[] {
  const newest = stepText(BLOCKED_TURNS - 1);
  const shown: number[] = [];
  for (const [index, message] of messages.entries()) {
    if (
      message.kind === "event" &&
      message.event.kind === "output" &&
      message.event.chunk?.includes(newest)
    ) {
      shown.push(index);
    }
  }
  return shown;
}

/** A viewport attach over a live seat, read through its first paint. */
async function failingViewport(): Promise<{
  readonly world: World;
  readonly peer: Peer;
  readonly seat: SeatName;
  readonly process: SeatProcess;
}> {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const { peer } = await viewportPeer(world, seat);
  return { world, peer, seat, process };
}

describe("a viewport paint larger than one frame", () => {
  test("a dense screen's paint arrives across frames that join back whole", async () => {
    const world = await startedWorld();
    const size = { cols: 120, rows: 100 };
    const seat = await denseSeat(world, size);
    const expected = world.features.screens.paint(seat, size, { shouldRestoreInputModes: false });
    if (!expected.ok) {
      throw new Error("the seat has no screen");
    }
    const peer = await hostPeer(world);
    peer.verb("attach", { seat, viewport: size });
    await untilUnread(peer, 2);
    await settled();
    const messages = peer.messages();
    attachAckOf(leadingResponse(messages, "the viewport ack"));
    const paint = messages.slice(1);
    expect(paint.length).toBeGreaterThan(1);
    expect(joinedOutput(paint)).toBe(expected.value.bytes);
    expect(peer.connection.transport.isDestroyed).toBe(false);
    await world.server.close();
  });

  test("a paint no observer queue could hold ends the stream and says why", async () => {
    const world = await startedWorld();
    const size = { cols: 200, rows: 100 };
    const seat = await denseSeat(world, size);
    const peer = await hostPeer(world);
    peer.verb("attach", { seat, viewport: size });
    await untilUnread(peer, 2);
    await settled();
    const messages = peer.messages();
    attachAckOf(leadingResponse(messages, "the viewport ack"));
    expect(messages.slice(1).map((_, index) => onlyEvent(messages, index + 1))).toEqual([
      { kind: "exit", seat: "agent-1" },
    ]);
    expect(world.logger.errors()).toEqual(["viewport paint exceeds the observer queue; stream dropped"]);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});

describe("viewport divergence recovery", () => {
  test("one drain sends exactly one resync paint, last, then the stream paints again", async () => {
    const { world, peer, process } = await blockedViewport();
    expect(peer.connection.transport.isDestroyed).toBe(false);
    drainTransport(peer);
    await settled();
    // What was queued flushes, then exactly one resync at the screen as it is now.
    const messages = peer.messages();
    expect(framesShowingNewest(messages)).toEqual([messages.length - 1]);
    // A second drain paints nothing and sends nothing.
    peer.connection.hooks.drained();
    await settled();
    expect(peer.unreadCount()).toBe(0);
    // Divergence is over: the next change paints and arrives at once.
    await printed(process, "\rlive again");
    const next = peer.messages();
    expect(next).toHaveLength(1);
    expect(outputChunk(onlyEvent(next, 0))).toContain("live again");
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("a resync paint still queued is not painted again when it flushes", async () => {
    const { world, peer, process } = await blockedViewport();
    expect(peer.connection.transport.isDestroyed).toBe(false);
    // Let the old queue flush (one full take per queued frame) but take nothing more, so the
    // exit-edge resync itself stays queued.
    peer.connection.transport.takeScript.length = 0;
    for (let index = 0; index < OBSERVER_QUEUE_FRAMES; index += 1) {
      peer.connection.transport.takeScript.push(ROOMY_TAKE_BYTES);
    }
    stallTransport(peer, RESYNC_STALLED_WRITES);
    peer.connection.hooks.drained();
    await settled();
    expect(framesShowingNewest(peer.allMessages())).toEqual([]);
    // Writable again: the queued resync flushes as the newest frame, and only once.
    drainTransport(peer);
    await settled();
    const messages = peer.messages();
    expect(framesShowingNewest(messages)).toEqual([messages.length - 1]);
    // And the stream is live again: the next change paints and arrives at once.
    await printed(process, "\rlive again");
    const next = peer.messages();
    expect(next).toHaveLength(1);
    expect(outputChunk(onlyEvent(next, 0))).toContain("live again");
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});

describe("a viewport paint that throws", () => {
  test("a screen change whose paint keeps failing ends the stream and the connection answers", async () => {
    const { world, peer, seat, process } = await failingViewport();
    world.features.engines.failCellReads({ count: 1000, after: 0 });
    await printed(process, "changed");
    expect(world.logger.errors()).toContain("viewport paint failed; stream dropped");
    expect(eventsRead(peer)).toEqual([{ kind: "exit", seat }]);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("a screen change whose paint fails once ends the stream once and writes nothing after", async () => {
    const { world, peer, seat, process } = await failingViewport();
    world.features.engines.failCellReads({ count: 1, after: 0 });
    await printed(process, "changed");
    // The screen library recovered at once, yet the stream was ended: no snapshot may follow it.
    expect(eventsRead(peer)).toEqual([{ kind: "exit", seat }]);
    await printed(process, "changed again");
    await printed(process, "\u0007");
    expect(peer.unreadCount()).toBe(0);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("a revision paint that fails ends the stream the same way", async () => {
    const { world, peer, seat, process } = await failingViewport();
    world.features.engines.failCellReads({ count: 1, after: 0 });
    // A bell moves only the revision, and the paint it asks for is what fails.
    await printed(process, "\u0007");
    expect(world.logger.errors()).toContain("viewport paint failed; stream dropped");
    expect(eventsRead(peer)).toEqual([{ kind: "exit", seat }]);
    await printed(process, "changed");
    expect(peer.unreadCount()).toBe(0);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});

describe("a viewport paint that throws after a stall or as the last stream", () => {
  test("a divergence repaint that fails ends the stream the same way", async () => {
    const { world, peer, seat, process } = await failingViewport();
    stallTransport(peer, STALLED_WRITES);
    // A stalled client: every change paints a new frame until the observer queue is full.
    for (let turn = 1; turn <= OBSERVER_QUEUE_FRAMES; turn += 1) {
      await printed(process, `\rturn ${String(turn).padStart(STEP_DIGITS, "0")}`);
    }
    // The next change's paint does not fit, so the observer diverges and the divergence repaint,
    // the one paint after it, throws.
    world.features.engines.failCellReads({ count: 1, after: 1 });
    await printed(process, "\rturn 257");
    expect(world.logger.errors()).toContain("viewport paint failed; stream dropped");
    drainTransport(peer);
    await settled();
    // What was queued flushes in order, and the stream-end frame closes it.
    const messages = peer.messages();
    expect(messages).toHaveLength(OBSERVER_QUEUE_FRAMES + 1);
    expect(onlyEvent(messages, OBSERVER_QUEUE_FRAMES)).toEqual({ kind: "exit", seat });
    await printed(process, "\rafter the end");
    expect(peer.unreadCount()).toBe(0);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("the idle lease is handed back once the failed stream was the last", async () => {
    const { world, peer, process } = await failingViewport();
    world.features.engines.failCellReads({ count: 1, after: 0 });
    await printed(process, "changed");
    world.clock.advance(NEARLY_IDLE_MS);
    expect(peer.connection.transport.isDestroyed).toBe(false);
    world.clock.advance(LEASE_OVERRUN_MS);
    expect(peer.connection.transport.isDestroyed).toBe(true);
    await world.server.close();
  });
});
