import { describe, expect, test } from "bun:test";
import { MAX_WAIT_MS } from "@seatd/protocol/waits";
import { okResult, onlyResponse, type Peer, settled, untilUnread } from "./_connection-peer.ts";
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
