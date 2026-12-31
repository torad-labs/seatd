import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  drainTransport,
  errorOf,
  eventsRead,
  okResult,
  onlyResponse,
  type Peer,
  settled,
  stallTransport,
  subscribeAckOf,
  untilUnread,
  utf8,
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
/** Lines enough to fill a stalled subscriber's queue, so it diverges and its output events are dropped. */
const OVERFLOWING_OUTPUTS = 300;
/** Writes a stalled peer takes nothing of, enough that the queue behind them fills. */
const STALLED_WRITES = 600;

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
  await printed(process, "step 1");
  const peer = await subscribedQuietly(world, seat, THRESHOLD_MS);
  await afterMs(world, THRESHOLD_MS - EARLY_OUTPUT_MS);
  await printed(process, "building");
  const printedAt = world.clock.now();
  eventsRead(peer);
  await afterMs(world, EARLY_OUTPUT_MS);
  expect(peer.unreadCount()).toBe(0);
  await afterMs(world, THRESHOLD_MS - EARLY_OUTPUT_MS - LAST_MS);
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
  const events = eventsRead(peer);
  expect(events.find((event) => event.kind === "resumed")).toEqual({
    kind: "resumed",
    seat: "agent-1",
    silentForMs: QUIET_IN_ALL_MS,
    lastOutputAt: world.clock.now(),
  });
  expect(events.map((event) => event.kind).toSorted((left, right) => left.localeCompare(right))).toEqual([
    "output",
    "resumed",
    "screen-hash-change",
  ]);

  // The watch starts over from the new output.
  await afterMs(world, THRESHOLD_MS);
  await untilUnread(peer, 1);
  expect(eventsRead(peer)).toMatchObject([{ kind: "silent", silentForMs: THRESHOLD_MS }]);
  await world.server.close();
});

test("only an opted-in subscriber hears an already quiet seat after its ack; exit cancels both", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, "hung");
  const plain = await hostPeer(world);
  plain.verb("subscribe", { seat });
  await untilUnread(plain, 1);
  subscribeAckOf(onlyResponse(plain.messages()));
  await afterMs(world, ALREADY_QUIET_MS);
  const peer = await subscribedQuietly(world, seat, THRESHOLD_MS);
  await settled();
  await untilUnread(peer, 1);
  expect(eventsRead(peer)).toMatchObject([{ kind: "silent", silentForMs: ALREADY_QUIET_MS }]);
  expect(plain.unreadCount()).toBe(0);
  process.exit({ code: 0, signal: undefined });
  await settled();
  expect(eventsRead(plain)).toEqual([{ kind: "exit", seat: "agent-1" }]);
  expect(eventsRead(peer)).toEqual([{ kind: "exit", seat: "agent-1" }]);
  await afterMs(world, ALREADY_QUIET_MS);
  expect(plain.unreadCount()).toBe(0);
  expect(peer.unreadCount()).toBe(0);
  await world.server.close();
});

test("invalid thresholds create no subscription and the first exit cancels a valid timer before it fires", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const plain = await hostPeer(world);
  for (const silentForMs of REFUSED_THRESHOLDS) {
    plain.verb("subscribe", { seat, silentForMs });
    await untilUnread(plain, 1);
    expect(errorOf(onlyResponse(plain.messages())).error, JSON.stringify(silentForMs)).toBe("MALFORMED");
  }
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

test("a subscriber that stopped reading and dropped its output events still hears the seat resume", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, "building");
  const peer = await subscribedQuietly(world, seat, THRESHOLD_MS);
  stallTransport(peer, STALLED_WRITES);
  for (let index = 0; index < OVERFLOWING_OUTPUTS; index += 1) {
    process.emit(utf8(`line-${index}`));
  }
  await settled();
  await afterMs(world, THRESHOLD_MS);
  // Printed while the subscriber still reads nothing: its output event is dropped, the screen still draws it.
  await printed(process, "done");
  drainTransport(peer);
  await settled();
  const kinds = eventsRead(peer).map((event) => event.kind);
  // The stalled subscriber dropped output events: fewer reached it than the seat printed.
  expect(kinds.filter((kind) => kind === "output").length).toBeLessThan(OVERFLOWING_OUTPUTS);
  expect(kinds.filter((kind) => kind === "silent" || kind === "resumed")).toEqual(["silent", "resumed"]);
  await world.server.close();
});

test("a seat whose process exited is never reported silent, though its screen remains", async () => {
  const world = await startedWorld();
  const host = await hostPeer(world);
  host.verb("spawn", { seat: "kept", provider: "claude", remainOnExit: true });
  await untilUnread(host, 1);
  okResult(onlyResponse(host.messages()));
  const [process] = world.features.launcher.processes;
  if (process === undefined) {
    throw new Error("The spawn started no process.");
  }
  await printed(process, "final output");
  process.exit({ code: 0, signal: undefined });
  await settled();
  const peer = await subscribedQuietly(world, seatNamed("kept"), THRESHOLD_MS);
  await afterMs(world, ALREADY_QUIET_MS);
  await afterMs(world, LONG_QUIET_MS);
  expect(eventsRead(peer).map((event) => event.kind)).not.toContain("silent");
  await world.server.close();
});

test('a silence watch combined with events: ["silent"] emits only silent frames without output or resumed', async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  await printed(process, "step 1");
  const peer = await hostPeer(world);
  peer.verb("subscribe", { seat, silentForMs: THRESHOLD_MS, events: ["silent"] });
  await untilUnread(peer, 1);
  expect(subscribeAckOf(onlyResponse(peer.messages())).events).toEqual(["silent"]);

  await afterMs(world, THRESHOLD_MS);
  await untilUnread(peer, 1);
  expect(eventsRead(peer)).toMatchObject([{ kind: "silent", seat: "agent-1", silentForMs: THRESHOLD_MS }]);

  await printed(process, "resumed work");
  await settled();
  expect(peer.unreadCount()).toBe(0);

  await afterMs(world, THRESHOLD_MS);
  await untilUnread(peer, 1);
  expect(eventsRead(peer)).toMatchObject([{ kind: "silent", seat: "agent-1", silentForMs: THRESHOLD_MS }]);
  await world.server.close();
});
