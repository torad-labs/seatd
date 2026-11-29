import { expect, test } from "bun:test";
import {
  attachAckOf,
  errorOf,
  leadingResponse,
  onlyEvent,
  onlyResponse,
  outputChunk,
  resizeAckOf,
  settled,
  untilUnread,
} from "./_connection-peer.ts";
import {
  DEFAULT_GRID,
  hostPeer,
  liveSeat,
  printed,
  startedWorld,
  tokenPeer,
  typedInto,
} from "./_connection-world.ts";

const ESC = "\u001b";
const BRACKETED_PASTE_ON = `${ESC}[?2004h`;
const BRACKETED_PASTE_OFF = `${ESC}[?2004l`;
const PASTE_END_MARKER = `${ESC}[201~`;

test("an unchanged watchResize still paints behind its acknowledgement to repair local reflow", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, "unchanged target>");
  const peer = await hostPeer(world);
  const viewport = { cols: 80, rows: 24 };
  peer.verb("watch", { seat, viewport });
  await untilUnread(peer, 2);
  peer.messages();
  peer.verb("watchResize", { seat, ...viewport });
  await untilUnread(peer, 2);
  const resized = peer.messages();
  expect(resizeAckOf(leadingResponse(resized, "unchanged watchResize ack"))).toEqual({
    isViewport: true,
    ...viewport,
  });
  expect(outputChunk(onlyEvent(resized, 1))).toContain("unchanged target>");
  expect(process.size).toEqual(DEFAULT_GRID);
  expect(world.features.screens.sizeOf(seat)).toEqual(DEFAULT_GRID);
  await world.server.close();
});

test("watch snapshots and watchResize leave the canonical screen and PTY dimensions unchanged", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, "ready>");
  const peer = await hostPeer(world);
  peer.verb("watch", { seat, viewport: { cols: 100, rows: 30 } });
  await untilUnread(peer, 2);
  const initial = peer.messages();
  expect(initial).toHaveLength(2);
  expect(attachAckOf(leadingResponse(initial, "watch ack")).viewport).toEqual({
    cols: 100,
    rows: 30,
    canonicalCols: 80,
    canonicalRows: 24,
  });
  expect(outputChunk(onlyEvent(initial, 1))).toContain("ready>");
  peer.verb("watchResize", { seat, cols: 150, rows: 40, viewport: false });
  await untilUnread(peer, 2);
  const resized = peer.messages();
  expect(resized).toHaveLength(2);
  expect(resizeAckOf(leadingResponse(resized, "watchResize ack"))).toEqual({
    isViewport: true,
    cols: 150,
    rows: 40,
  });
  expect(outputChunk(onlyEvent(resized, 1))).toContain("ready>");
  expect(world.features.screens.sizeOf(seat)).toEqual(DEFAULT_GRID);
  expect(process.size).toEqual(DEFAULT_GRID);
  await settled();
  expect(peer.unreadCount()).toBe(0);
  await world.server.close();
});

test("concurrent watch viewers keep independent live crops and cannot alter PTY dimensions", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const first = await hostPeer(world);
  const second = await hostPeer(world);
  first.verb("watch", { seat, viewport: { cols: 40, rows: 10 } });
  second.verb("watch", { seat, viewport: { cols: 100, rows: 30 } });
  await untilUnread(first, 2);
  await untilUnread(second, 2);
  first.messages();
  second.messages();
  first.verb("watchResize", { seat, cols: 20, rows: 5 });
  await untilUnread(first, 2);
  first.messages();
  await settled();
  expect(second.unreadCount()).toBe(0);
  await printed(process, "shared");
  const firstPaint = outputChunk(onlyEvent(first.messages(), 0));
  const secondPaint = outputChunk(onlyEvent(second.messages(), 0));
  const expectedFirst = world.features.screens.paint(
    seat,
    { cols: 20, rows: 5 },
    { shouldRestoreInputModes: false },
  );
  const expectedSecond = world.features.screens.paint(
    seat,
    { cols: 100, rows: 30 },
    { shouldRestoreInputModes: false },
  );
  expect(expectedFirst.ok && firstPaint === expectedFirst.value.bytes).toBe(true);
  expect(expectedSecond.ok && secondPaint === expectedSecond.value.bytes).toBe(true);
  expect(firstPaint).toContain("shared");
  expect(secondPaint).toContain("shared");
  expect(world.features.screens.sizeOf(seat)).toEqual(DEFAULT_GRID);
  expect(process.size).toEqual(DEFAULT_GRID);
  first.connection.hooks.closed();
  await settled();
  await printed(process, " after detach");
  expect(first.unreadCount()).toBe(0);
  expect(outputChunk(onlyEvent(second.messages(), 0))).toContain("after detach");
  expect(process.size).toEqual(DEFAULT_GRID);
  await world.server.close();
});

test("watch validates geometry, and neither a failed request nor a seat's crop of another seat resizes a PTY", async () => {
  const world = await startedWorld();
  const first = await liveSeat(world, "agent-1");
  const second = await liveSeat(world, "agent-2");
  const peer = await tokenPeer(world, first.token);
  // A seat may address another seat, and its viewport there is this connection's crop only.
  peer.verb("watchResize", { seat: second.seat, cols: 150, rows: 40 });
  await untilUnread(peer, 1);
  expect(resizeAckOf(onlyResponse(peer.messages()))).toEqual({ isViewport: true, cols: 150, rows: 40 });
  peer.verb("watch", { seat: first.seat, viewport: { cols: 0, rows: 30 } });
  await untilUnread(peer, 1);
  expect(errorOf(onlyResponse(peer.messages())).error).toBe("MALFORMED");
  peer.verb("watchResize", { seat: first.seat, cols: 150, rows: 0 });
  await untilUnread(peer, 1);
  expect(errorOf(onlyResponse(peer.messages())).error).toBe("MALFORMED");
  // A viewport resize before a stream exists is only an acknowledgement, never a canonical resize.
  peer.verb("watchResize", { seat: first.seat, cols: 150, rows: 40 });
  await untilUnread(peer, 1);
  expect(resizeAckOf(onlyResponse(peer.messages()))).toEqual({ isViewport: true, cols: 150, rows: 40 });
  expect(first.process.size).toEqual(DEFAULT_GRID);
  expect(second.process.size).toEqual(DEFAULT_GRID);
  expect(world.features.screens.sizeOf(first.seat)).toEqual(DEFAULT_GRID);
  expect(world.features.screens.sizeOf(second.seat)).toEqual(DEFAULT_GRID);
  await world.server.close();
});

test("an attach token may watch only its own seat without changing the terminal size", async () => {
  const world = await startedWorld();
  const first = await liveSeat(world, "agent-1");
  const second = await liveSeat(world, "agent-2");
  const minted = world.features.access.mintAttachToken({
    requester: { kind: "host" },
    seat: first.seat,
    isSeatLive: true,
    isQuiesced: false,
  });
  if (!minted.ok) {
    throw new Error("mint refused");
  }
  const peer = await tokenPeer(world, minted.value.token);
  peer.verb("watch", { seat: first.seat, viewport: { cols: 100, rows: 30 } });
  await untilUnread(peer, 2);
  expect(attachAckOf(leadingResponse(peer.messages(), "watch ack")).seat).toBe(first.seat);
  peer.verb("watchResize", { seat: first.seat, cols: 150, rows: 40 });
  await untilUnread(peer, 2);
  expect(resizeAckOf(leadingResponse(peer.messages(), "watchResize ack"))).toEqual({
    isViewport: true,
    cols: 150,
    rows: 40,
  });
  peer.verb("watch", { seat: second.seat, viewport: { cols: 100, rows: 30 } });
  await untilUnread(peer, 1);
  expect(errorOf(onlyResponse(peer.messages())).error).toBe("PRINCIPAL_DENIED");
  peer.verb("watchResize", { seat: second.seat, cols: 150, rows: 40 });
  await untilUnread(peer, 1);
  expect(errorOf(onlyResponse(peer.messages())).error).toBe("PRINCIPAL_DENIED");
  expect(first.process.size).toEqual(DEFAULT_GRID);
  expect(second.process.size).toEqual(DEFAULT_GRID);
  await world.server.close();
});

test("legacy attach and resize still grow the PTY, and watch reports that actual canonical grid", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const controller = await hostPeer(world);
  controller.verb("attach", { seat, viewport: { cols: 100, rows: 30 } });
  await untilUnread(controller, 2);
  controller.messages();
  expect(process.size).toEqual({ cols: 100, rows: 30 });
  controller.verb("resize", { seat, viewport: true, cols: 110, rows: 40 });
  await untilUnread(controller, 2);
  controller.messages();
  expect(process.size).toEqual({ cols: 110, rows: 40 });
  const viewer = await hostPeer(world);
  viewer.verb("watch", { seat, viewport: { cols: 150, rows: 50 } });
  await untilUnread(viewer, 2);
  expect(attachAckOf(leadingResponse(viewer.messages(), "watch ack")).viewport).toEqual({
    cols: 150,
    rows: 50,
    canonicalCols: 110,
    canonicalRows: 40,
  });
  expect(world.features.screens.sizeOf(seat)).toEqual({ cols: 110, rows: 40 });
  expect(process.size).toEqual({ cols: 110, rows: 40 });
  await world.server.close();
});

test("watch initial paint and mode-only updates preserve bracketed paste without weakening submit refusal", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, `ready>${BRACKETED_PASTE_ON}`);
  const baseline = world.features.screens.readFrame(seat);
  const peer = await hostPeer(world);
  peer.verb("watch", { seat, viewport: { cols: 100, rows: 30 } });
  await untilUnread(peer, 2);
  const initial = peer.messages();
  expect(attachAckOf(leadingResponse(initial, "watch ack")).seat).toBe(seat);
  expect(outputChunk(onlyEvent(initial, 1))).toContain(BRACKETED_PASTE_ON);
  await printed(process, BRACKETED_PASTE_OFF);
  const disabled = peer.messages();
  expect(disabled).toHaveLength(1);
  expect(outputChunk(onlyEvent(disabled, 0))).toContain(BRACKETED_PASTE_OFF);
  expect(world.features.screens.readFrame(seat)).toEqual(baseline);
  await printed(process, BRACKETED_PASTE_OFF);
  expect(peer.unreadCount()).toBe(0);
  await printed(process, BRACKETED_PASTE_ON);
  const enabled = peer.messages();
  expect(enabled).toHaveLength(1);
  expect(outputChunk(onlyEvent(enabled, 0))).toContain(BRACKETED_PASTE_ON);
  expect(world.features.screens.readFrame(seat)).toEqual(baseline);
  peer.verb("submit", { seat, text: `must not type${PASTE_END_MARKER}\rsecond command` });
  await untilUnread(peer, 1);
  const refused = errorOf(onlyResponse(peer.messages()));
  expect(refused.error).toBe("SPAWN_FAILED");
  expect(typedInto(process)).toBe("");
  expect(process.size).toEqual(DEFAULT_GRID);
  expect(world.features.screens.sizeOf(seat)).toEqual(DEFAULT_GRID);
  await world.server.close();
});
