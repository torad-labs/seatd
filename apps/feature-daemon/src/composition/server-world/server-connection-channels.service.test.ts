import { describe, expect, test } from "bun:test";
import { MAX_WAIT_MS } from "@seatd/protocol/waits";
import {
  okResult,
  onlyResponse,
  type Peer,
  settled,
  stallTransport,
  untilUnread,
} from "./_connection-peer.ts";
import { hostPeer, startedWorld, type World } from "./_connection-world.ts";

const CHANNEL = "deploy-done";

/** A client that starts waiting on the channel and then closes its connection before any signal. */
async function waitThenLeave(world: World): Promise<void> {
  const leaving = await hostPeer(world);
  leaving.verb("waitFor", { channel: CHANNEL, timeoutMs: MAX_WAIT_MS });
  await settled();
  leaving.connection.hooks.closed();
  await settled();
}

/** The one reply a peer gets to the verb it just sent. */
async function replyOf(peer: Peer): Promise<ReturnType<typeof okResult>> {
  await untilUnread(peer, 1);
  return okResult(onlyResponse(peer.messages()));
}

describe("a channel wait whose client has gone", () => {
  test("a client that disconnects mid-wait does not take the signal a later waiter needs", async () => {
    const world = await startedWorld();
    await waitThenLeave(world);
    const signaler = await hostPeer(world);
    signaler.verb("signalChannel", { channel: CHANNEL });
    expect(await replyOf(signaler)).toEqual({ channel: CHANNEL, woken: 0 });
    const waiter = await hostPeer(world);
    waiter.verb("waitFor", { channel: CHANNEL, timeoutMs: 0 });
    expect(await replyOf(waiter)).toEqual({ channel: CHANNEL, signaled: true });
    await world.server.close();
  });

  test("the wait of a client that disconnected holds no timer until its deadline", async () => {
    const world = await startedWorld();
    const timersBefore = world.clock.pendingTimers;
    await waitThenLeave(world);
    expect(world.clock.pendingTimers).toBe(timersBefore);
    await world.server.close();
  });
});

/** A client waiting on the channel, its wait parked in the daemon. */
async function waiting(world: World): Promise<Peer> {
  const waiter = await hostPeer(world);
  waiter.verb("waitFor", { channel: CHANNEL, timeoutMs: MAX_WAIT_MS });
  await settled();
  return waiter;
}

/** What a client that starts waiting after the signal hears by its deadline, which it gives no time. */
async function laterWaitHears(world: World): Promise<ReturnType<typeof okResult>> {
  const later = await hostPeer(world);
  later.verb("waitFor", { channel: CHANNEL, timeoutMs: 0 });
  await settled();
  world.clock.advance(0);
  return await replyOf(later);
}

describe("a signal whose woken waiter never gets its reply", () => {
  test("a waiter whose connection drops after the wake, before its reply is written, gives the signal back", async () => {
    const world = await startedWorld();
    const dropped = await waiting(world);
    stallTransport(dropped, 1);
    const signaler = await hostPeer(world);
    signaler.verb("signalChannel", { channel: CHANNEL });
    await settled();
    dropped.connection.hooks.closed();
    expect(await replyOf(signaler)).toEqual({ channel: CHANNEL, woken: 0 });
    expect(await laterWaitHears(world)).toEqual({ channel: CHANNEL, signaled: true });
    await world.server.close();
  });

  test("a waiter whose reply cannot be written gives the signal back", async () => {
    const world = await startedWorld();
    const gone = await waiting(world);
    gone.connection.transport.peerGone();
    const signaler = await hostPeer(world);
    signaler.verb("signalChannel", { channel: CHANNEL });
    expect(await replyOf(signaler)).toEqual({ channel: CHANNEL, woken: 0 });
    expect(gone.connection.transport.isDestroyed).toBe(true);
    expect(await laterWaitHears(world)).toEqual({ channel: CHANNEL, signaled: true });
    await world.server.close();
  });

  test("a waiter that gets its reply keeps the signal, and none is left for a later wait", async () => {
    const world = await startedWorld();
    const waiter = await waiting(world);
    const signaler = await hostPeer(world);
    signaler.verb("signalChannel", { channel: CHANNEL });
    expect(await replyOf(signaler)).toEqual({ channel: CHANNEL, woken: 1 });
    expect(await replyOf(waiter)).toEqual({ channel: CHANNEL, signaled: true });
    expect(await laterWaitHears(world)).toEqual({ channel: CHANNEL, signaled: false });
    await world.server.close();
  });
});
