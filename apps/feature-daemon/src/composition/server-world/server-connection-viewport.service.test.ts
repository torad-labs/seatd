import { describe, expect, test } from "bun:test";
import { eventsRead, onlyEvent, outputChunk, settled, untilUnread } from "./_connection-peer.ts";
import {
  canonicalOf,
  DEFAULT_GRID,
  hostPeer,
  liveSeat,
  printed,
  startedWorld,
  viewportPeer,
} from "./_connection-world.ts";

describe("a viewport attach", () => {
  test("paints one snapshot of the screen after the ack, and nothing more on a quiet screen", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    await printed(process, "ready>");
    const { peer, ack, paint } = await viewportPeer(world, seat);
    expect(ack.seat).toBe("agent-1");
    expect(paint).toContain("ready>");
    // Quiet afterwards: no replay, no second paint.
    await settled();
    expect(peer.unreadCount()).toBe(0);
    await world.server.close();
  });

  test("repaints once on a screen change and skips a turn that leaves the screen as it was", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const { peer } = await viewportPeer(world, seat);
    await printed(process, "more");
    const changed = peer.messages();
    expect(changed).toHaveLength(1);
    expect(outputChunk(onlyEvent(changed, 0))).toContain("more");
    // A bell moves the screen's revision and changes nothing on it.
    await printed(process, "\u0007");
    expect(peer.unreadCount()).toBe(0);
    await world.server.close();
  });

  test("the latest interactive attach shrinks the seat to its own window", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    expect(world.features.seats.resize(seat, { cols: 100, rows: 30 }).ok).toBe(true);
    const { ack } = await viewportPeer(world, seat);
    // The newest interactive viewer owns the reflow, rather than seeing a crop of the older grid.
    expect(ack.viewport).toEqual({ cols: 80, rows: 24, canonicalCols: 80, canonicalRows: 24 });
    expect(canonicalOf(world, seat)).toEqual(DEFAULT_GRID);
    expect(process.size).toEqual(DEFAULT_GRID);
    await world.server.close();
  });

  test("a viewport larger than the canonical grid grows the model and the PTY together", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    expect(process.size).toEqual(DEFAULT_GRID);
    const { ack } = await viewportPeer(world, seat, { viewport: { cols: 100, rows: 30 } });
    expect(ack.viewport).toEqual({ cols: 100, rows: 30, canonicalCols: 100, canonicalRows: 30 });
    expect(canonicalOf(world, seat)).toEqual({ cols: 100, rows: 30 });
    expect(process.size).toEqual({ cols: 100, rows: 30 });
    await world.server.close();
  });
});

test("each latest interactive window owns the grid while read-only watchers never change it", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "latest-window");
    const watcher = await hostPeer(world);
    watcher.verb("watch", { seat, viewport: { cols: 500, rows: 200 } });
    await untilUnread(watcher, 2);
    watcher.messages();
    for (const viewport of [
      { cols: 156, rows: 84 },
      { cols: 104, rows: 83 },
      { cols: 313, rows: 87 },
      { cols: 80, rows: 24 },
      { cols: 120, rows: 12 },
    ]) {
      const { peer, ack, paint } = await viewportPeer(world, seat, { viewport });
      expect(ack.viewport).toEqual({
        ...viewport,
        canonicalCols: viewport.cols,
        canonicalRows: viewport.rows,
      });
      expect(process.size).toEqual(viewport);
      expect(canonicalOf(world, seat)).toEqual(viewport);
      expect(paint).toContain(`\u001b[${viewport.rows};1H`);
      watcher.verb("watchResize", { seat, cols: 40, rows: 10 });
      await settled();
      watcher.messages();
      expect(process.size).toEqual(viewport);
      expect(canonicalOf(world, seat)).toEqual(viewport);
      peer.connection.hooks.closed();
      await settled();
    }
  } finally {
    await world.server.close();
  }
});

describe("viewport revision paints", () => {
  test("a bell that changes nothing on the screen paints nothing", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const { peer } = await viewportPeer(world, seat);
    await printed(process, "\u0007");
    expect(peer.unreadCount()).toBe(0);
    await world.server.close();
  });

  test("raw attach and subscribe never paint", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await hostPeer(world);
    peer.verb("attach", { seat });
    await untilUnread(peer, 1);
    peer.messages();
    peer.verb("subscribe", { seat });
    await untilUnread(peer, 1);
    peer.messages();
    await printed(process, "\u0007");
    // The raw stream gets the byte as printed and the subscriber its notification, and no paint.
    expect(eventsRead(peer)).toEqual([
      { kind: "output", seat: "agent-1", chunk: "\u0007" },
      { kind: "output", seat: "agent-1" },
    ]);
    await world.server.close();
  });

  test("an ended viewport stream paints nothing after its end", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const { peer } = await viewportPeer(world, seat);
    process.exit({ code: 0, signal: undefined });
    await untilUnread(peer, 1);
    expect(onlyEvent(peer.messages(), 0).kind).toBe("exit");
    const next = await liveSeat(world, "agent-1");
    await printed(next.process, "a new episode");
    expect(peer.unreadCount()).toBe(0);
    await world.server.close();
  });

  test("a closed connection's viewport paints nothing after it closed", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const { peer } = await viewportPeer(world, seat);
    peer.connection.hooks.closed();
    await settled();
    await printed(process, "after the close");
    await printed(process, "\u0007");
    expect(peer.unreadCount()).toBe(0);
    expect(world.logger.errors()).toEqual([]);
    await world.server.close();
  });
});

describe("a viewport stream whose seat's exit no one observed", () => {
  test("ends without a code or a signal", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const { peer } = await viewportPeer(world, seat);
    process.exit({ code: undefined, signal: undefined });
    await untilUnread(peer, 1);
    expect(eventsRead(peer)).toEqual([{ kind: "exit", seat: "agent-1" }]);
    await world.server.close();
  });
});
