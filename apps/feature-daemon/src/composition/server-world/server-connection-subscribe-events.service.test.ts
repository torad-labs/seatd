import { describe, expect, test } from "bun:test";
import { buildScopedEventFrame } from "@seatd/protocol/frame-builders";
import {
  FRAME_HEADER_BYTES,
  MAX_OBSERVER_QUEUE_FRAMES,
  MAX_OUTBOUND_BUFFER_BYTES,
} from "@seatd/protocol/limits";
import { readSubscribeEventsAck, type SubscribeEventsAck } from "@seatd/protocol/verb-subscribe-events";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import { SEAT_NAME_MAX_BYTES } from "#kernel/seat-name.ts";
import {
  ANSWERS_AS_HOST,
  drainTransport,
  errorOf,
  eventsRead,
  onlyResponse,
  type Peer,
  probeConnection,
  settled,
  stallTransport,
  untilUnread,
  utf8,
} from "./_connection-peer.ts";
import {
  attachTokenFor,
  hostPeer,
  liveSeat,
  printed,
  type SeatProcess,
  seatNamed,
  startedWorld,
  tokenPeer,
  type World,
} from "./_connection-world.ts";

async function spawnGroupedSeat(
  world: World,
  name: string,
  groupRaw: string,
): Promise<{ readonly process: SeatProcess }> {
  const group = parseSeatGroup(groupRaw);
  if (!group.ok) {
    throw new Error(`bad group ${groupRaw}`);
  }
  const spawned = await world.features.ports.seats.spawn({
    seat: seatNamed(name),
    provider: "claude",
    workDir: undefined,
    episodeLabel: undefined,
    extraArgs: [],
    env: {},
    model: undefined,
    requester: { kind: "host" },
    labels: {},
    group: group.value,
  });
  if (!spawned.ok) {
    throw new Error(`spawn failed: ${spawned.error.kind}`);
  }
  const process = world.features.launcher.processes.at(-1);
  if (process === undefined) {
    throw new Error("no process spawned");
  }
  return { process };
}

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

    const inGroup = await spawnGroupedSeat(world, "worker-1", "workers");
    const otherGroup = await spawnGroupedSeat(world, "other-1", "other");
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
    expect(world.features.ports.events.scopedObserverCount()).toBe(2);
    allPeer.connection.hooks.closed();
    groupPeer.connection.hooks.closed();
    await settled();
    expect(world.features.ports.events.scopedObserverCount()).toBe(0);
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

    const { process } = await spawnGroupedSeat(world, "worker-1", "workers");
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

describe("subscribeEvents access control", () => {
  test("refuses attach tokens with PRINCIPAL_DENIED", async () => {
    const world = await startedWorld();
    const { seat } = await liveSeat(world, "worker-1");
    const peer = await tokenPeer(world, attachTokenFor(world, seat));

    peer.verb("subscribeEvents", { scope: "all" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("PRINCIPAL_DENIED");
    peer.verb("subscribeEvents", { scope: "group", group: "workers" });
    await untilUnread(peer, 1);
    expect(errorOf(onlyResponse(peer.messages())).error).toBe("PRINCIPAL_DENIED");
    expect(world.features.ports.events.scopedObserverCount()).toBe(0);
    await world.server.close();
  });
});

describe("subscribeEvents backpressure", () => {
  test("emits diverged under backpressure, keeps connection alive, and resumes after drain", async () => {
    const world = await startedWorld();
    const name = `agent-${"n".repeat(SEAT_NAME_MAX_BYTES - "agent-".length)}`;
    const { process } = await liveSeat(world, name);
    const peer = await hostPeer(world);

    peer.verb("subscribeEvents", { scope: "all" });
    await untilUnread(peer, 1);
    readAckFrom(peer);

    const sampleBytes =
      FRAME_HEADER_BYTES +
      utf8(
        JSON.stringify(
          buildScopedEventFrame({
            kind: "output",
            seat: name,
            group: null,
            pid: 1,
            io: "pty",
            activity: "working",
            seq: 1,
          }),
        ),
      ).byteLength;
    const outputs = Math.ceil(MAX_OUTBOUND_BUFFER_BYTES / sampleBytes) + 1;
    stallTransport(peer, outputs + 1);
    for (let index = 0; index < outputs; index += 1) {
      process.emit(utf8("x"));
    }
    await settled();
    expect(peer.connection.transport.isDestroyed).toBe(false);
    drainTransport(peer);
    await settled();
    expect(eventsRead(peer).some((event) => event.kind === "diverged")).toBe(true);

    await printed(process, "after-drain");
    expect(eventsRead(peer).some((event) => event.kind === "output" && event.seat === name)).toBe(true);
    expect(await probeConnection(peer)).toEqual(ANSWERS_AS_HOST);
    await world.server.close();
  });
});
const STALL_SLACK = 40;
const FLOOD_SLACK = 30;

describe("subscribeEvents overflow preservation", () => {
  test("a stalled subscriber keeps the exit and diverged notices across a later overflow on the same stream", async () => {
    const world = await startedWorld();
    const { process: exiting } = await spawnGroupedSeat(world, "exit-a", "workers");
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
