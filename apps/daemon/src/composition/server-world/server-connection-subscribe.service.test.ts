import { describe, expect, test } from "bun:test";
import { buildEventFrame } from "@seatd/protocol/frame-builders";
import { FRAME_HEADER_BYTES, MAX_OUTBOUND_BUFFER_BYTES } from "@seatd/protocol/limits";
import { seatNamed } from "#kernel/_seat-names.ts";
import { SEAT_NAME_MAX_BYTES } from "#kernel/seat-name.ts";
import {
  ANSWERS_AS_HOST,
  drainTransport,
  errorOf,
  eventsRead,
  onlyResponse,
  probeConnection,
  settled,
  stallTransport,
  subscribeAckOf,
  untilUnread,
  utf8,
} from "./_connection-peer.ts";
import { hostPeer, liveSeat, printed, startedWorld } from "./_connection-world.ts";

const HIGH_RATE_OUTPUT_LINES = 100;

test("only an opted-in subscriber hears a changed assessment on the same working word", async () => {
  const world = await startedWorld();
  const { seat } = await liveSeat(world, "agent-1");
  const peer = await hostPeer(world);
  const legacy = await hostPeer(world);
  peer.verb("subscribe", { seat, activity: true });
  legacy.verb("subscribe", { seat });
  await untilUnread(peer, 1);
  await untilUnread(legacy, 1);
  peer.messages();
  legacy.messages();
  world.features.events.activityChanged(seat, "working", { assessed: "unknown" });
  eventsRead(peer);
  world.features.events.activityChanged(seat, "working");
  world.features.events.activityChanged(seat, "working");
  await settled();
  expect(eventsRead(peer)).toEqual([{ kind: "activity", seat }]);
  expect(eventsRead(legacy)).toEqual([]);
  await world.server.close();
});

describe("a subscription", () => {
  test("receives only live notifications under the requested name, without payloads or retained history", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await hostPeer(world);
    const renamed = seatNamed("agent-renamed");
    expect(world.features.seats.rename(seat, renamed).ok).toBe(true);
    await printed(process, "before the subscribe");
    peer.verb("subscribe", { seat: renamed });
    await untilUnread(peer, 1);
    expect(subscribeAckOf(onlyResponse(peer.messages())).seat).toBe(renamed);
    await settled();
    expect(peer.unreadCount()).toBe(0);
    await printed(process, "after the subscribe");
    expect(eventsRead(peer)).toEqual([
      { kind: "output", seat: renamed },
      { kind: "screen-hash-change", seat: renamed },
    ]);
    await world.server.close();
  });
});

describe("a subscriber that stops reading", () => {
  test("a subscriber that stops reading keeps its connection, and hears again once it drains", async () => {
    const world = await startedWorld();
    // The longest name a seat may have, and enough outputs that their notifications, kept whole,
    // would pass the 4 MiB connection cap that destroys the connection.
    const name = `agent-${"n".repeat(SEAT_NAME_MAX_BYTES - "agent-".length)}`;
    const { seat, process } = await liveSeat(world, name);
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat });
    await untilUnread(peer, 1);
    subscribeAckOf(onlyResponse(peer.messages()));
    const notificationBytes =
      FRAME_HEADER_BYTES + utf8(JSON.stringify(buildEventFrame("output", name))).byteLength;
    const outputs = Math.ceil(MAX_OUTBOUND_BUFFER_BYTES / notificationBytes) + 1;
    stallTransport(peer, outputs + 1);
    for (let index = 0; index < outputs; index += 1) {
      process.emit(utf8("x"));
    }
    await settled();
    expect(peer.connection.transport.isDestroyed).toBe(false);
    drainTransport(peer);
    await settled();
    // A backed-up subscriber is paused: what it was not sent is dropped, never queued behind it.
    expect(peer.unreadCount()).toBe(0);
    await printed(process, "after the drain");
    expect(eventsRead(peer)).toEqual([
      { kind: "output", seat },
      { kind: "screen-hash-change", seat },
    ]);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});

test("subscribe with events drops high-rate output and hash frames at the socket boundary", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const filtered = await hostPeer(world);
  const plain = await hostPeer(world);

  for (const invalid of [[], ["bogus"], ["idle", "idle"]]) {
    filtered.verb("subscribe", { seat, events: invalid });
    await untilUnread(filtered, 1);
    expect(errorOf(onlyResponse(filtered.messages())).error, JSON.stringify(invalid)).toBe("MALFORMED");
  }

  filtered.verb("subscribe", { seat, events: ["exited", "idle"] });
  plain.verb("subscribe", { seat });
  await untilUnread(filtered, 1);
  await untilUnread(plain, 1);
  expect(subscribeAckOf(onlyResponse(filtered.messages()))).toEqual({
    isSubscribed: true,
    seat,
    events: ["exited", "idle"],
  });
  expect(subscribeAckOf(onlyResponse(plain.messages()))).toEqual({ isSubscribed: true, seat });

  for (let index = 0; index < HIGH_RATE_OUTPUT_LINES; index += 1) {
    await printed(process, `line-${index}`);
  }
  world.features.events.activityChanged(seat, "working", { assessed: "unknown" });
  world.features.events.activityChanged(seat, "working");
  await settled();

  expect(eventsRead(plain).length).toBeGreaterThanOrEqual(HIGH_RATE_OUTPUT_LINES);
  expect(filtered.unreadCount()).toBe(0);

  world.features.events.activityChanged(seat, "idle");
  await settled();
  expect(eventsRead(filtered)).toEqual([{ kind: "activity", seat, activity: "idle" }]);

  process.exit({ code: 0, signal: undefined });
  await settled();
  expect(eventsRead(filtered)).toEqual([{ kind: "exit", seat }]);
  await world.server.close();
});

test("a filter that omits exit tears down its stream on process exit without emitting an exit frame", async () => {
  const world = await startedWorld();
  const { seat, process } = await liveSeat(world, "agent-1");
  const peer = await hostPeer(world);
  peer.verb("subscribe", { seat, events: ["idle"] });
  await untilUnread(peer, 1);
  expect(subscribeAckOf(onlyResponse(peer.messages())).events).toEqual(["idle"]);

  process.exit({ code: 0, signal: undefined });
  await settled();
  expect(peer.unreadCount()).toBe(0);
  expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
  await world.server.close();
});
