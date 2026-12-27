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

/** Whether the connection is destroyed just short of its idle lease, and then once past it. */
function destroyedAroundLease(world: World, peer: Peer): boolean[] {
  return [NEARLY_IDLE_MS, LEASE_OVERRUN_MS].map((turn) => {
    world.clock.advance(turn);
    return peer.connection.transport.isDestroyed;
  });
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

test("a delayed resync and a free drain each end in one newest paint, without disturbing the other viewport", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const { peer: free } = await viewportPeer(world, seat);
  const { peer: held } = await viewportPeer(world, seat);
  for (const peer of [free, held]) {
    stallTransport(peer, STALLED_WRITES);
  }
  for (let turn = 0; turn < BLOCKED_TURNS; turn += 1) {
    await printed(process, `\r${stepText(turn)}`);
  }
  drainTransport(free);
  held.connection.transport.takeScript.length = 0;
  for (let index = 0; index < OBSERVER_QUEUE_FRAMES; index += 1) {
    held.connection.transport.takeScript.push(ROOMY_TAKE_BYTES);
  }
  stallTransport(held, RESYNC_STALLED_WRITES);
  held.connection.hooks.drained();
  await settled();
  expect(framesShowingNewest(held.allMessages())).toEqual([]);
  const first = free.messages();
  expect(framesShowingNewest(first)).toEqual([first.length - 1]);
  drainTransport(held);
  await settled();
  const delayed = held.messages();
  expect(framesShowingNewest(delayed)).toEqual([delayed.length - 1]);
  expect(delayed.at(-1)).toEqual(first.at(-1));
  for (const peer of [free, held]) {
    expect(peer.connection.transport.isDestroyed).toBe(false);
    peer.connection.hooks.drained();
    await settled();
    expect(peer.unreadCount()).toBe(0);
  }
  await printed(process, "\rlive again");
  for (const peer of [free, held]) {
    const next = peer.messages();
    expect(next).toHaveLength(1);
    expect(outputChunk(onlyEvent(next, 0))).toContain("live again");
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
  }
  await world.server.close();
});

describe("a viewport paint that throws", () => {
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

  test("a paint that fails ends the stream once, logs one line, keeps the peer usable and hands back the idle lease", async () => {
    for (const { label, failures, change } of [
      { label: "every paint fails", failures: 1000, change: "changed" },
      { label: "one paint fails", failures: 1, change: "changed" },
      // A bell moves only the revision, and the paint it asks for is what fails.
      { label: "one paint asked for by a bell fails", failures: 1, change: "\u0007" },
    ]) {
      const { world, peer, seat, process } = await failingViewport();
      world.features.engines.failCellReads({ count: failures, after: 0 });
      await printed(process, change);
      expect(eventsRead(peer), label).toEqual([{ kind: "exit", seat }]);
      // Even where the screen library recovered at once the stream was ended: no snapshot may follow it.
      for (const later of ["changed again", "\u0007"]) {
        await printed(process, later);
        expect(peer.unreadCount(), label).toBe(0);
      }
      expect(world.logger.errors(), label).toEqual(["viewport paint failed; stream dropped"]);
      expect(await probeConnection(peer), label).toEqual(ANSWERS_AS_HOST);
      expect(destroyedAroundLease(world, peer), label).toEqual([false, true]);
      await world.server.close();
    }
    // This peer sends nothing after its stream ended, so the end itself must have restarted the lease.
    const { world, peer, process } = await failingViewport();
    world.features.engines.failCellReads({ count: 1, after: 0 });
    await printed(process, "changed");
    expect(eventsRead(peer)).toEqual([{ kind: "exit", seat: "agent-1" }]);
    expect(destroyedAroundLease(world, peer)).toEqual([false, true]);
    await world.server.close();
  });
});
