import { describe, expect, test } from "bun:test";
import {
  ANSWERS_AS_HOST,
  drainTransport,
  errorOf,
  okResult,
  onlyResponse,
  probeConnection,
  settled,
  untilUnread,
} from "./_connection-peer.ts";
import {
  hostPeer,
  IDLE_LEASE_MS,
  LEASE_OVERRUN_MS,
  liveSeat,
  NEARLY_IDLE_MS,
  printed,
  seatNamed,
  startedWorld,
} from "./_connection-world.ts";

// A text long enough that two copies of it in one reply pass a frame: an earlier daemon enqueued
// such a row before sendMessage was bounded.
const OVERSIZED_TEXT_CHARS = 140_000;
// A spawn that waits on a slow systemd sits past the idle lease by this much: six minutes.
const SIX_MINUTES_MS = 360_000;

describe("infrastructure failures", () => {
  test("a terminal library that throws under a spawn answers SPAWN_FAILED in order, and the connection survives", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    world.features.launcher.throwNextSpawn("disk on fire");
    peer.verb("spawn", { seat: "agent-1", provider: "claude" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("SPAWN_FAILED");
    expect(world.logger.errors()).toEqual(["verb infrastructure failure"]);
    // The pump completed instead of dropping the socket: the next request is answered.
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("a throwing initial viewport paint answers the attach itself, once, and leaves no stream", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await hostPeer(world);
    world.features.engines.failCellReads({ count: 1, after: 0 });
    peer.verb("attach", { seat, viewport: { cols: 80, rows: 24 } });
    await untilUnread(peer, 1);
    const failure = onlyResponse(peer.messages());
    expect(errorOf(failure).error).toBe("SPAWN_FAILED");
    if (failure.ok) {
      throw new Error("expected a refusal");
    }
    expect(failure.reason).toBe("internal error");
    // The paint was prepared before the ack, so no ack ever preceded this failure: one request,
    // one reply. Nothing else follows, and no stream survived the setup.
    await printed(process, "after the failed attach");
    expect(peer.unreadCount()).toBe(0);
    expect(world.logger.errors()).toEqual(["verb infrastructure failure"]);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});

describe("a reply too large for one frame", () => {
  test("is answered SPAWN_FAILED in its place, in order, and the connection keeps answering", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    // The text is twice in the reply: as the message and as its hash.
    const text = `host: ${"x".repeat(OVERSIZED_TEXT_CHARS)}`;
    world.features.deliveries.insert({
      messageId: "message-big",
      sender: "host",
      recipient: seatNamed("agent-1"),
      text,
      normalizedHash: text,
      idempotencyKey: undefined,
      state: "confirmed",
      attempts: 1,
      failureReason: undefined,
      baselineBytes: 0,
      priorMatches: 0,
      enqueuedAt: 1,
      updatedAt: 2,
      screenHash: undefined,
      actuatedAt: undefined,
    });
    peer.verb("deliveryStatus", { messageId: "message-big" });
    peer.verb("whoami");
    await untilUnread(peer, 2);
    const [tooLarge, next] = peer.messages();
    if (tooLarge?.kind !== "response" || next?.kind !== "response") {
      throw new Error("expected two replies");
    }
    expect(tooLarge.response).toEqual({
      ok: false,
      error: "SPAWN_FAILED",
      reason: "reply too large for one frame",
    });
    expect(okResult(next.response).seat).toBe("host");
    expect(peer.connection.transport.isDestroyed).toBe(false);
    expect(world.logger.errors()).toEqual(["reply too large for one frame; answered in its place"]);
    await world.server.close();
  });
});

describe("a verb that runs past the idle lease", () => {
  test("is still answered, and the lease runs again from its answer", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    // systemd is slow to list the survivors, so the spawn waits on it.
    const release = world.features.scopes.holdSurvivorScans();
    peer.verb("spawn", { seat: "agent-1", provider: "claude" });
    await settled();
    // Six minutes with no traffic either way while the spawn runs: the request is not idle.
    world.clock.advance(SIX_MINUTES_MS);
    expect(peer.connection.transport.isDestroyed).toBe(false);
    release();
    await untilUnread(peer, 1);
    expect(okResult(onlyResponse(peer.messages())).seat).toBe("agent-1");
    world.clock.advance(NEARLY_IDLE_MS);
    expect(peer.connection.transport.isDestroyed).toBe(false);
    world.clock.advance(LEASE_OVERRUN_MS);
    expect(peer.connection.transport.isDestroyed).toBe(true);
    expect(onlyResponse(peer.messages())).toEqual({
      ok: false,
      error: "BACKEND_DENIED",
      reason: "authenticated idle timeout",
    });
    await world.server.close();
  });
});

test("only the peer whose blocked reply flushes gets a fresh idle lease", async () => {
  const world = await startedWorld();
  const blocked = await hostPeer(world);
  const flushed = await hostPeer(world);
  blocked.connection.transport.takeScript.push(0);
  flushed.connection.transport.takeScript.push(0);
  blocked.verb("whoami");
  flushed.verb("whoami");
  await settled();
  world.clock.advance(NEARLY_IDLE_MS);
  expect(blocked.connection.transport.isDestroyed).toBe(false);
  expect(flushed.connection.transport.isDestroyed).toBe(false);

  // Both get a drain edge at the same time, but only one takes any bytes.
  blocked.connection.transport.takeScript.push(0);
  blocked.connection.hooks.drained();
  drainTransport(flushed);
  await settled();
  expect(blocked.unreadCount()).toBe(0);
  expect(okResult(onlyResponse(flushed.messages())).seat).toBe("host");
  world.clock.advance(LEASE_OVERRUN_MS);
  expect(blocked.connection.transport.isDestroyed).toBe(true);
  expect(flushed.connection.transport.isDestroyed).toBe(false);
  world.clock.advance(IDLE_LEASE_MS);
  expect(flushed.connection.transport.isDestroyed).toBe(true);
  await world.server.close();
});
