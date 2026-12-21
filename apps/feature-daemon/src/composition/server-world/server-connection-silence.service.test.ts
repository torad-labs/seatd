import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  errorOf,
  eventsRead,
  onlyResponse,
  type Peer,
  settled,
  subscribeAckOf,
  untilUnread,
} from "./_connection-peer.ts";
import { hostPeer, liveSeat, printed, startedWorld, type World } from "./_connection-world.ts";

/*
 * `subscribe` with `silentForMs` (`silent-for`): the subscriber hears `silent` once the seat printed nothing that
 * long, with the process evidence `status` reports, and `resumed` when it prints again. A plain subscription hears
 * neither, and the bytes it reads stay protocol 1's.
 */

const THRESHOLD_MS = 5000;
/** The last millisecond of the threshold, which turns quiet into silent. */
const LAST_MS = 1;
/** How long into the threshold the seat prints again in the test that puts the silence off. */
const EARLY_OUTPUT_MS = 2000;
/** How long a silent seat stays quiet before it prints again, past the threshold. */
const LONG_QUIET_MS = 15_000;
const QUIET_IN_ALL_MS: number = THRESHOLD_MS + LONG_QUIET_MS;
/** How long a seat was already quiet before anyone subscribed. */
const ALREADY_QUIET_MS = 10_000;
/** Just under the one-second floor. */
const UNDER_A_SECOND_MS = 999;
/** A threshold with a fraction of a millisecond. */
const FRACTIONAL_MS = 1500.5;
/** Thresholds the daemon refuses: under a second, a fraction, a duration string, and null. */
const REFUSED_THRESHOLDS: readonly JsonValue[] = [UNDER_A_SECOND_MS, FRACTIONAL_MS, "10m", null];

async function subscribedQuietly(world: World, seat: SeatName, silentForMs: number): Promise<Peer> {
  const peer = await hostPeer(world);
  peer.verb("subscribe", { seat, silentForMs });
  await untilUnread(peer, 1);
  subscribeAckOf(onlyResponse(peer.messages()));
  return peer;
}

/** Turns the clock and lets every timer, status read and flush that turn starts run out. */
async function afterMs(world: World, ms: number): Promise<void> {
  world.clock.advance(ms);
  await settled();
  await settled();
}

test("the seat is reported silent once it printed nothing for the threshold, and resumed when it prints", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, "building");
  const printedAt = world.clock.now();
  const peer = await subscribedQuietly(world, seat, THRESHOLD_MS);
  await afterMs(world, THRESHOLD_MS - LAST_MS);
  expect(peer.unreadCount()).toBe(0);
  await afterMs(world, LAST_MS);
  await untilUnread(peer, 1);
  const [silent] = eventsRead(peer);
  expect(silent).toMatchObject({
    kind: "silent",
    seat: "agent-1",
    silentForMs: THRESHOLD_MS,
    lastOutputAt: printedAt,
  });
  expect(silent).toHaveProperty("processCount");
  expect(silent).toHaveProperty("cpuDeltaTicks");

  // Still quiet: the subscriber is not told twice.
  await afterMs(world, LONG_QUIET_MS);
  expect(peer.unreadCount()).toBe(0);

  await printed(process, "done");
  const [resumed, ...rest] = eventsRead(peer);
  expect(resumed).toEqual({
    kind: "resumed",
    seat: "agent-1",
    silentForMs: QUIET_IN_ALL_MS,
    lastOutputAt: world.clock.now(),
  });
  expect(rest.map((event) => event.kind)).toEqual(["output", "screen-hash-change"]);

  // The watch starts over from the new output.
  await afterMs(world, THRESHOLD_MS);
  await untilUnread(peer, 1);
  expect(eventsRead(peer)).toMatchObject([{ kind: "silent", silentForMs: THRESHOLD_MS }]);
  await world.server.close();
});

test("output inside the threshold puts the silence off until the seat is quiet for all of it", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, "step 1");
  const peer = await subscribedQuietly(world, seat, THRESHOLD_MS);
  await afterMs(world, THRESHOLD_MS - EARLY_OUTPUT_MS);
  await printed(process, "step 2");
  eventsRead(peer);
  await afterMs(world, EARLY_OUTPUT_MS);
  expect(peer.unreadCount()).toBe(0);
  await afterMs(world, THRESHOLD_MS - EARLY_OUTPUT_MS);
  await untilUnread(peer, 1);
  expect(eventsRead(peer)).toMatchObject([{ kind: "silent", silentForMs: THRESHOLD_MS }]);
  await world.server.close();
});

test("a seat already quiet past the threshold is reported silent right after the ack", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, "hung");
  await afterMs(world, ALREADY_QUIET_MS);
  const peer = await subscribedQuietly(world, seat, THRESHOLD_MS);
  await settled();
  await untilUnread(peer, 1);
  expect(eventsRead(peer)).toMatchObject([{ kind: "silent", silentForMs: ALREADY_QUIET_MS }]);
  await world.server.close();
});

test("a plain subscription hears no silence, and the seat's exit ends a watching one", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const plain = await hostPeer(world);
  plain.verb("subscribe", { seat });
  await untilUnread(plain, 1);
  subscribeAckOf(onlyResponse(plain.messages()));
  const watching = await subscribedQuietly(world, seat, THRESHOLD_MS);
  process.exit({ code: 0, signal: undefined });
  await settled();
  expect(eventsRead(plain)).toEqual([{ kind: "exit", seat: "agent-1" }]);
  expect(eventsRead(watching)).toEqual([{ kind: "exit", seat: "agent-1" }]);
  await afterMs(world, ALREADY_QUIET_MS);
  expect(plain.unreadCount()).toBe(0);
  expect(watching.unreadCount()).toBe(0);
  await world.server.close();
});

test("a threshold that is not a whole number of milliseconds from one second is refused", async () => {
  const world = await startedWorld();
  const { seat } = await liveSeat(world, "agent-1");
  const peer = await hostPeer(world);
  for (const silentForMs of REFUSED_THRESHOLDS) {
    peer.verb("subscribe", { seat, silentForMs });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("MALFORMED");
  }
  await world.server.close();
});
