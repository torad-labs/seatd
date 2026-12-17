import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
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
/** Enough refused writes that the daemon writes nothing more to a client that stopped reading. */
const STALLED_WRITES = 16;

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

/** A waiting client that stopped reading: the daemon cannot write its reply. */
async function silentWaiting(world: World): Promise<Peer> {
  const waiter = await waiting(world);
  stallTransport(waiter, STALLED_WRITES);
  return waiter;
}

/** Signals the channel from a fresh client and answers what it was told. */
async function signaled(world: World): Promise<ReturnType<typeof okResult>> {
  const signaler = await hostPeer(world);
  signaler.verb("signalChannel", { channel: CHANNEL });
  return await replyOf(signaler);
}

/** What a client that starts waiting after the signal hears by its deadline, which it gives no time. */
async function laterWaitHears(world: World): Promise<ReturnType<typeof okResult>> {
  const later = await hostPeer(world);
  later.verb("waitFor", { channel: CHANNEL, timeoutMs: 0 });
  await settled();
  world.clock.advance(0);
  return await replyOf(later);
}

const WOKE_ONE: JsonObject = { channel: CHANNEL, woken: 1 };
const SIGNALED: JsonObject = { channel: CHANNEL, signaled: true };
const UNSIGNALED: JsonObject = { channel: CHANNEL, signaled: false };

describe("a signal whose woken waiter never gets its reply", () => {
  test("a waiter whose connection drops after the wake, before its reply is written, gives the signal back", async () => {
    const world = await startedWorld();
    const dropped = await silentWaiting(world);
    expect(await signaled(world)).toEqual(WOKE_ONE);
    dropped.connection.hooks.closed();
    expect(await laterWaitHears(world)).toEqual(SIGNALED);
    expect(await laterWaitHears(world)).toEqual(UNSIGNALED);
    await world.server.close();
  });

  test("a waiter whose reply cannot be written gives the signal back", async () => {
    const world = await startedWorld();
    const gone = await waiting(world);
    gone.connection.transport.peerGone();
    expect(await signaled(world)).toEqual(WOKE_ONE);
    expect(gone.connection.transport.isDestroyed).toBe(true);
    expect(await laterWaitHears(world)).toEqual(SIGNALED);
    await world.server.close();
  });

  test("a waiter that gets its reply keeps the signal, and none is left for a later wait", async () => {
    const world = await startedWorld();
    const waiter = await waiting(world);
    expect(await signaled(world)).toEqual(WOKE_ONE);
    expect(await replyOf(waiter)).toEqual(SIGNALED);
    expect(await laterWaitHears(world)).toEqual(UNSIGNALED);
    await world.server.close();
  });
});

describe("a signaler never waits on a woken waiter's connection", () => {
  test("a silent waiter does not hold the signaler, and the signal comes back when the daemon lets it go", async () => {
    const world = await startedWorld();
    const silent = await silentWaiting(world);
    expect(await signaled(world)).toEqual(WOKE_ONE);
    world.clock.advance(AUTHENTICATED_IDLE_TIMEOUT_MS);
    expect(silent.connection.transport.isDestroyed).toBe(true);
    // The socket reports its close once destroyed, as a real one does.
    silent.connection.hooks.closed();
    await settled();
    expect(await laterWaitHears(world)).toEqual(SIGNALED);
    await world.server.close();
  });

  test("with one silent and one live waiter, the live one has it at once, and it is not handed on twice", async () => {
    const world = await startedWorld();
    const silent = await silentWaiting(world);
    const live = await waiting(world);
    expect(await signaled(world)).toEqual({ channel: CHANNEL, woken: 2 });
    expect(await replyOf(live)).toEqual(SIGNALED);
    silent.connection.hooks.closed();
    await settled();
    expect(await laterWaitHears(world)).toEqual(UNSIGNALED);
    await world.server.close();
  });

  test("the signaler's next verb is answered while the woken waiter still has not read", async () => {
    const world = await startedWorld();
    await silentWaiting(world);
    const signaler = await hostPeer(world);
    signaler.verb("signalChannel", { channel: CHANNEL });
    signaler.verb("whoami");
    await untilUnread(signaler, 2);
    expect(signaler.messages().map((message) => okResult(onlyResponse([message])))).toEqual([
      WOKE_ONE,
      { seat: "host" },
    ]);
    await world.server.close();
  });

  test("a wait queued behind a silent one on a dropping connection takes nothing, and the signal is kept once", async () => {
    const world = await startedWorld();
    const dropping = await silentWaiting(world);
    dropping.verb("waitFor", { channel: CHANNEL, timeoutMs: MAX_WAIT_MS });
    await settled();
    expect(await signaled(world)).toEqual(WOKE_ONE);
    await settled();
    dropping.connection.hooks.closed();
    await settled();
    expect(await laterWaitHears(world)).toEqual(SIGNALED);
    expect(await laterWaitHears(world)).toEqual(UNSIGNALED);
    await world.server.close();
  });
});
