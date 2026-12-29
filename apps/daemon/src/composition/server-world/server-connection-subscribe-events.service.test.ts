import { describe, expect, test } from "bun:test";
import { MAX_OBSERVER_QUEUE_FRAMES } from "@seatd/protocol/limits";
import { readSubscribeEventsAck, type SubscribeEventsAck } from "@seatd/protocol/verb-subscribe-events";
import { groupNamed, seatNamed } from "#kernel/_seat-names.ts";
import {
  drainTransport,
  eventsRead,
  onlyResponse,
  type Peer,
  settled,
  stallTransport,
  untilUnread,
  utf8,
} from "./_connection-peer.ts";
import { hostPeer, liveSeat, printed, startedWorld } from "./_connection-world.ts";

function readAckFrom(peer: Peer): SubscribeEventsAck {
  const response = onlyResponse(peer.messages());
  if (!response.ok) {
    throw new Error(`expected ok ack, got ${response.error}: ${response.reason}`);
  }
  const parsed = readSubscribeEventsAck(response.result);
  if (!parsed.ok) {
    throw new Error(`bad ack: ${parsed.error.reason}`);
  }
  return parsed.value;
}

describe("subscribeEvents filtering and teardown", () => {
  test("streams spawned, output, and exit for --all and filters by --group", async () => {
    const world = await startedWorld();
    const allPeer = await hostPeer(world);
    const groupPeer = await hostPeer(world);

    allPeer.verb("subscribeEvents", { scope: "all" });
    groupPeer.verb("subscribeEvents", { scope: "group", group: "workers" });
    await untilUnread(allPeer, 1);
    await untilUnread(groupPeer, 1);
    expect(readAckFrom(allPeer)).toEqual({ isSubscribed: true, scope: "all" });
    expect(readAckFrom(groupPeer)).toEqual({ isSubscribed: true, scope: "group", group: "workers" });

    const inGroup = await liveSeat(world, "worker-1", { group: groupNamed("workers") });
    const otherGroup = await liveSeat(world, "other-1", { group: groupNamed("other") });
    await printed(inGroup.process, "hello-worker");
    await printed(otherGroup.process, "hello-other");
    inGroup.process.exit({ code: 0, signal: undefined });
    otherGroup.process.exit({ code: 1, signal: "SIGTERM" });
    await settled();

    const groupEvents = eventsRead(groupPeer);
    expect(groupEvents.every((event) => event.seat === "worker-1")).toBe(true);
    expect(groupEvents.map((event) => event.kind)).toEqual(["spawned", "output", "exit"]);
    expect(groupEvents[2]).toMatchObject({ kind: "exit", group: "workers", activity: "dead", exitCode: 0 });
    expect(eventsRead(allPeer).map((event) => `${event.kind}:${event.seat}`)).toEqual([
      "spawned:worker-1",
      "spawned:other-1",
      "output:worker-1",
      "output:other-1",
      "exit:worker-1",
      "exit:other-1",
    ]);
    expect(world.features.events.scopedObserverCount()).toBe(2);
    allPeer.connection.hooks.closed();
    groupPeer.connection.hooks.closed();
    await settled();
    expect(world.features.events.scopedObserverCount()).toBe(0);
    await world.server.close();
  });
});

describe("subscribeEvents live rename", () => {
  test("a renamed seat's scoped output and metadata carry its display name and keep its group", async () => {
    const world = await startedWorld();
    const groupPeer = await hostPeer(world);
    const otherPeer = await hostPeer(world);
    groupPeer.verb("subscribeEvents", { scope: "group", group: "workers" });
    otherPeer.verb("subscribeEvents", { scope: "group", group: "other" });
    await untilUnread(groupPeer, 1);
    await untilUnread(otherPeer, 1);
    readAckFrom(groupPeer);
    readAckFrom(otherPeer);

    const { process } = await liveSeat(world, "worker-1", { group: groupNamed("workers") });
    await printed(process, "before-rename");
    expect(world.features.seats.rename(seatNamed("worker-1"), seatNamed("renamed-1")).ok).toBe(true);
    await printed(process, "after-rename");
    process.exit({ code: 0, signal: undefined });
    await settled();

    const events = eventsRead(groupPeer);
    const outputs = events.filter((event) => event.kind === "output");
    expect(outputs.map((event) => event.seat)).toEqual(["worker-1", "renamed-1"]);
    expect(outputs.every((event) => "group" in event && event.group === "workers")).toBe(true);
    const exit = events.find((event) => event.kind === "exit");
    expect(exit).toMatchObject({ seat: "renamed-1", group: "workers", io: "pty", activity: "dead" });

    // A subscriber to another group hears nothing from the renamed workers seat.
    expect(eventsRead(otherPeer)).toEqual([]);
    await world.server.close();
  });
});

const STALL_SLACK = 40;
const FLOOD_SLACK = 30;

describe("subscribeEvents overflow preservation", () => {
  test("a stalled subscriber keeps the exit and diverged notices across a later overflow on the same stream", async () => {
    const world = await startedWorld();
    const { process: exiting } = await liveSeat(world, "exit-a", { group: groupNamed("workers") });
    const flooding = await liveSeat(world, "flood-a");
    const peer = await hostPeer(world);

    peer.verb("subscribeEvents", { scope: "all" });
    await untilUnread(peer, 1);
    readAckFrom(peer);

    // The peer stops reading; every later write takes nothing.
    stallTransport(peer, MAX_OBSERVER_QUEUE_FRAMES + STALL_SLACK);
    // Seat A exits: an exit frame that bypasses the caps lands on the stalled stream.
    exiting.exit({ code: 0, signal: undefined });
    await settled();
    // Flooding B pushes this stream past the observer's frame cap, dropping stale output.
    for (let index = 0; index < MAX_OBSERVER_QUEUE_FRAMES + FLOOD_SLACK; index += 1) {
      flooding.process.emit(utf8("x"));
    }
    await settled();
    expect(peer.connection.transport.isDestroyed).toBe(false);

    drainTransport(peer);
    await settled();
    const events = eventsRead(peer);
    expect(events.some((event) => event.kind === "exit" && event.seat === "exit-a")).toBe(true);
    expect(events.some((event) => event.kind === "diverged")).toBe(true);
    await world.server.close();
  });
});
