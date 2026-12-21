import { describe, expect, test } from "bun:test";
import { buildEventFrame } from "@seatd/protocol/frame-builders";
import { FRAME_HEADER_BYTES, MAX_OUTBOUND_BUFFER_BYTES } from "@seatd/protocol/limits";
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
import { hostPeer, liveSeat, printed, seatNamed, startedWorld } from "./_connection-world.ts";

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
  world.features.events.activityChanged(seatNamed(seat), "working", { assessed: "unknown" });
  eventsRead(peer);
  world.features.events.activityChanged(seatNamed(seat), "working");
  world.features.events.activityChanged(seatNamed(seat), "working");
  await settled();
  expect(eventsRead(peer)).toEqual([{ kind: "activity", seat }]);
  expect(eventsRead(legacy)).toEqual([]);
  await world.server.close();
});

describe("a subscription", () => {
  test("hears notifications without payloads", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat });
    await untilUnread(peer, 1);
    expect(subscribeAckOf(onlyResponse(peer.messages())).seat).toBe("agent-1");
    await printed(process, "some output");
    // The output, then the screen change it made: each by kind alone.
    expect(eventsRead(peer)).toEqual([
      { kind: "output", seat: "agent-1" },
      { kind: "screen-hash-change", seat: "agent-1" },
    ]);
    await world.server.close();
  });

  test("a seat with no screen is refused and the connection survives", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.verb("subscribe", { seat: "ghost-9" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("UNKNOWN_SEAT");
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });

  test("receives live notifications only, not retained history", async () => {
    const world = await startedWorld();
    const { seat, process } = await liveSeat(world, "agent-1");
    const peer = await hostPeer(world);
    await printed(process, "before the subscribe");
    peer.verb("subscribe", { seat });
    await untilUnread(peer, 1);
    expect(subscribeAckOf(onlyResponse(peer.messages())).seat).toBe("agent-1");
    await settled();
    expect(peer.unreadCount()).toBe(0);
    await printed(process, "after the subscribe");
    expect(eventsRead(peer)).toEqual([
      { kind: "output", seat: "agent-1" },
      { kind: "screen-hash-change", seat: "agent-1" },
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
