import { describe, expect, test } from "bun:test";
import { buildScopedEventFrame } from "@seatd/protocol/frame-builders";
import { FRAME_HEADER_BYTES, MAX_OUTBOUND_BUFFER_BYTES } from "@seatd/protocol/limits";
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
