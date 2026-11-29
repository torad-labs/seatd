import { describe, expect, test } from "bun:test";
import {
  ANSWERS_AS_HOST,
  errorOf,
  leadingResponse,
  onlyEvent,
  onlyResponse,
  outputChunk,
  probeConnection,
  resizeAckOf,
  settled,
  untilUnread,
} from "./_connection-peer.ts";
import {
  canonicalOf,
  DEFAULT_GRID,
  hostPeer,
  liveSeat,
  printed,
  startedWorld,
  viewportPeer,
} from "./_connection-world.ts";

describe("a viewport resize", () => {
  test("a larger viewport grows the canonical grid and the PTY, and repaints after the ack", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const { peer } = await viewportPeer(world, seat);
    peer.verb("resize", { seat, viewport: true, cols: 100, rows: 30 });
    await untilUnread(peer, 2);
    await settled();
    const messages = peer.messages();
    expect(messages).toHaveLength(2);
    const ack = leadingResponse(messages, "the resize ack");
    expect(resizeAckOf(ack)).toEqual({ isViewport: true, cols: 100, rows: 30 });
    expect(onlyEvent(messages, 1).kind).toBe("output");
    expect(canonicalOf(world, seat)).toEqual({ cols: 100, rows: 30 });
    expect(process.size).toEqual({ cols: 100, rows: 30 });
    await world.server.close();
  });

  test("a smaller interactive window shrinks both the canonical grid and PTY", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const { peer } = await viewportPeer(world, seat);
    peer.verb("resize", { seat, viewport: true, cols: 100, rows: 30 });
    await untilUnread(peer, 2);
    await settled();
    peer.messages();
    peer.verb("resize", { seat, viewport: true, cols: 40, rows: 10 });
    await untilUnread(peer, 2);
    await settled();
    const messages = peer.messages();
    expect(messages).toHaveLength(2);
    const ack = leadingResponse(messages, "the resize ack");
    expect(resizeAckOf(ack)).toEqual({ isViewport: true, cols: 40, rows: 10 });
    // The application reflows to this window before its complete paint is acknowledged.
    expect(onlyEvent(messages, 1).kind).toBe("output");
    expect(canonicalOf(world, seat)).toEqual({ cols: 40, rows: 10 });
    expect(process.size).toEqual({ cols: 40, rows: 10 });
    await world.server.close();
  });
});

describe("a viewport resize for another seat, and a PTY that refuses it", () => {
  test("a resize for another seat acks without retargeting this viewport", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const other = await liveSeat(world, "agent-2");
    const { peer } = await viewportPeer(world, seat);
    peer.verb("resize", { seat: other.seat, viewport: true, cols: 100, rows: 30 });
    await untilUnread(peer, 1);
    await settled();
    // This connection holds no viewport for the other seat, so its own crop never moves.
    expect(resizeAckOf(onlyResponse(peer.messages()))).toEqual({ isViewport: true, cols: 100, rows: 30 });
    expect(canonicalOf(world, other.seat)).toEqual({ cols: 100, rows: 30 });
    expect(other.process.size).toEqual({ cols: 100, rows: 30 });
    expect(canonicalOf(world, seat)).toEqual(DEFAULT_GRID);
    expect(process.size).toEqual(DEFAULT_GRID);
    await world.server.close();
  });

  test("a PTY that refuses the resize leaves the model grid where it was, so the same request is refused again", async () => {
    // A capped seat being killed still has its screen, and its PTY takes no resize.
    const world = await startedWorld({ isCapping: true });
    const { seat, process } = await liveSeat(world, "agent-1");
    const killing = world.features.seats.kill(seat);
    await settled();
    expect(world.features.seats.isAlive(seat)).toBe(true);
    const peer = await hostPeer(world);
    peer.verb("resize", { seat, viewport: true, cols: 100, rows: 30 });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("UNKNOWN_SEAT");
    expect(canonicalOf(world, seat)).toEqual(DEFAULT_GRID);
    // Were the grow spent, the model would already be 100x30 and this one would ack with no PTY call.
    peer.verb("resize", { seat, viewport: true, cols: 100, rows: 30 });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("UNKNOWN_SEAT");
    expect(canonicalOf(world, seat)).toEqual(DEFAULT_GRID);
    expect(process.size).toEqual(DEFAULT_GRID);
    process.exit({ code: undefined, signal: "SIGKILL" });
    await killing;
    await world.server.close();
  });
});

test("a refused smaller window preserves the whole prior screen, not just its dimensions", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "agent-1");
    await printed(process, "\u001b[24;1Hkeep this bottom row\u001b[1;1Hkeep this top row");
    const before = world.features.screens.readFrame(seat);
    world.features.launcher.breakResizes(process.pid);
    const peer = await hostPeer(world);
    peer.verb("resize", { seat, viewport: true, cols: 40, rows: 10 });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("SPAWN_FAILED");
    expect(world.features.screens.readFrame(seat)).toEqual(before);
    expect(canonicalOf(world, seat)).toEqual(DEFAULT_GRID);
    expect(process.size).toEqual(DEFAULT_GRID);
  } finally {
    await world.server.close();
  }
});

describe("a viewport resize whose repaint or PTY call throws", () => {
  test("a repaint that throws answers the resize itself, once, and nothing retargets", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const { peer } = await viewportPeer(world, seat);
    // Keep the target grid unchanged so the failure is in this request’s paint, not an
    // independent revision paint from resizing the shared screen.
    expect(world.features.seats.resize(seat, { cols: 90, rows: 28 }).ok).toBe(true);
    await settled();
    peer.messages();
    world.features.engines.failCellReads({ count: 1, after: 0 });
    peer.verb("resize", { seat, viewport: true, cols: 90, rows: 28 });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("SPAWN_FAILED");
    // The repaint was computed before the ack, so the failure is the resize's only reply.
    await settled();
    expect(peer.unreadCount()).toBe(0);
    expect(world.logger.errors()).toEqual(["verb infrastructure failure"]);
    // The stream kept its watch and its crop: the next change paints at 80x24.
    await printed(process, "still watched");
    const repainted = peer.messages();
    expect(repainted).toHaveLength(1);
    const atOldCrop = world.features.screens.paint(seat, DEFAULT_GRID, { shouldRestoreInputModes: false });
    expect(atOldCrop.ok && outputChunk(onlyEvent(repainted, 0)) === atOldCrop.value.bytes).toBe(true);
    peer.verb("resize", { seat, viewport: true, cols: 90, rows: 28 });
    await untilUnread(peer, 2);
    await settled();
    const messages = peer.messages();
    expect(messages).toHaveLength(2);
    expect(resizeAckOf(leadingResponse(messages, "the resize ack"))).toEqual({
      isViewport: true,
      cols: 90,
      rows: 28,
    });
    const atNewCrop = world.features.screens.paint(
      seat,
      { cols: 90, rows: 28 },
      { shouldRestoreInputModes: false },
    );
    expect(atNewCrop.ok && outputChunk(onlyEvent(messages, 1)) === atNewCrop.value.bytes).toBe(true);
    expect(atNewCrop.ok && atOldCrop.ok && atNewCrop.value.bytes !== atOldCrop.value.bytes).toBe(true);
    await world.server.close();
  });

  test("a thrown PTY resize leaves the model grid where it was and answers SPAWN_FAILED", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    world.features.launcher.breakResizes(process.pid);
    const peer = await hostPeer(world);
    peer.verb("resize", { seat, viewport: true, cols: 100, rows: 30 });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("SPAWN_FAILED");
    expect(canonicalOf(world, seat)).toEqual(DEFAULT_GRID);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});
