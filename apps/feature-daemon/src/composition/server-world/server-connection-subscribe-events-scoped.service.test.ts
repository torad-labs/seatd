import { describe, expect, test } from "bun:test";
import { MAX_OBSERVER_QUEUE_FRAMES } from "@seatd/protocol/limits";
import type { SeatEventMessage } from "@seatd/protocol/messages.types";
import type { ScopedSeatEvent } from "#features/events/event.types.ts";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import {
  drainTransport,
  eventsRead,
  type Peer,
  settled,
  stallTransport,
  untilUnread,
  utf8,
} from "./_connection-peer.ts";
import {
  hostPeer,
  liveSeat,
  type SeatProcess,
  seatNamed,
  startedWorld,
  type World,
} from "./_connection-world.ts";

const PIPE_PID_A = 7100;
const PIPE_PID_B = 7101;

describe("subscribeEvents generation gating", () => {
  test("a pipe seat whose caller never reports shows no scoped activity; an established seat does", async () => {
    // The activity double observes the seats, as the daemon's does: a reading is produced for both, and only
    // the established generation may reach a scoped subscriber.
    const world = await startedWorld({ statusActivity: true });
    const received: ScopedSeatEvent[] = [];
    const subscription = world.features.events.subscribeScoped({
      deliver(event: ScopedSeatEvent): "queued" {
        received.push(event);
        return "queued";
      },
    });
    expect(subscription.ok).toBe(true);

    // A pipe launch whose caller never reports: admitted, planned, but no process, so no live pid.
    const launch = world.features.seats.pipes.launch();
    const spawnRequested = world.features.seats.spawn(
      {
        seat: seatNamed("pending-pipe"),
        provider: "claude",
        workDir: undefined,
        episodeLabel: undefined,
        extraArgs: [],
        env: {},
        model: undefined,
        requester: { kind: "host" },
        labels: {},
        group: undefined,
      },
      { ...launch.external },
    );
    // The plan settles without the caller ever starting a process.
    const plan = await launch.planned;
    expect(plan.seat).toBe(seatNamed("pending-pipe"));
    void spawnRequested.catch((failure: unknown) => {
      world.logger.error("pending pipe seat spawn failed", { failure });
    });
    await world.features.status.activityStateOf(seatNamed("pending-pipe"));
    expect(received.some((event) => event.kind === "activity" && event.seat === "pending-pipe")).toBe(false);

    // An established PTY seat does produce scoped activity from a status read.
    await liveSeat(world, "busy-pty");
    await world.features.status.activityStateOf(seatNamed("busy-pty"));
    expect(received.some((event) => event.kind === "activity" && event.seat === "busy-pty")).toBe(true);

    if (subscription.ok) {
      subscription.value.unsubscribe();
    }
    await world.server.close();
  });
});

describe("subscribeEvents pipe replacement", () => {
  test("a replaced pipe child's output carries the new pid, as the summary knows it", async () => {
    const workers = parseSeatGroup("workers");
    if (!workers.ok) {
      throw new Error("bad group workers");
    }
    const world = await startedWorld({ statusActivity: true });
    const received: ScopedSeatEvent[] = [];
    const subscription = world.features.events.subscribeScoped({
      deliver(event: ScopedSeatEvent): "queued" {
        received.push(event);
        return "queued";
      },
    });
    expect(subscription.ok).toBe(true);

    // A pipe seat whose caller starts and keeps its process: planned, admitted, reported started.
    const launch = world.features.seats.pipes.launch();
    const pipeSeat = seatNamed("pipe-repl");
    const spawnRequested = world.features.seats.spawn(
      {
        seat: pipeSeat,
        provider: "claude",
        workDir: undefined,
        episodeLabel: undefined,
        extraArgs: [],
        env: {},
        model: undefined,
        requester: { kind: "host" },
        labels: {},
        group: workers.value,
      },
      { ...launch.external },
    );
    const plan = await launch.planned;
    const startedReport = world.features.seats.pipes.report(pipeSeat, {
      token: plan.token,
      event: { kind: "started", pid: PIPE_PID_A },
    });
    expect(startedReport.ok).toBe(true);
    const spawned = await spawnRequested;
    expect(spawned.ok).toBe(true);

    world.features.events.output(pipeSeat, utf8("a"));
    // The caller replaces the child within the same generation; no new spawn is emitted.
    const replacedReport = world.features.seats.pipes.report(pipeSeat, {
      token: plan.token,
      event: { kind: "replaced", pid: PIPE_PID_B },
    });
    expect(replacedReport.ok).toBe(true);
    world.features.events.output(pipeSeat, utf8("b"));

    const outputs = received.filter((event) => event.kind === "output");
    expect(outputs.map((event) => event.pid)).toEqual([PIPE_PID_A, PIPE_PID_B]);
    expect(outputs.every((event) => event.isPipe === true)).toBe(true);
    expect(outputs.every((event) => event.group === "workers")).toBe(true);
    if (subscription.ok) {
      subscription.value.unsubscribe();
    }
    await world.server.close();
  });
});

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

const STALL_SLACK = 40;

async function overflowCycle(
  peer: Peer,
  other: { readonly process: SeatProcess },
  worker: { readonly process: SeatProcess },
  bytes: string,
): Promise<void> {
  stallTransport(peer, MAX_OBSERVER_QUEUE_FRAMES + STALL_SLACK);
  floodFrames(other.process, MAX_OBSERVER_QUEUE_FRAMES);
  worker.process.emit(utf8(bytes));
  await settled();
  drainTransport(peer);
  await settled();
}

function floodFrames(process: SeatProcess, frames: number): void {
  for (let index = 0; index < frames; index += 1) {
    process.emit(utf8("x"));
  }
}

function findWorkersAndDiverged(events: readonly SeatEventMessage[]): {
  readonly outputIndex: number;
  readonly divergedIndex: number;
} {
  return {
    outputIndex: events.findIndex((event) => event.kind === "output" && event.seat === "worker-1"),
    divergedIndex: events.findIndex((event) => event.kind === "diverged"),
  };
}

function seqOf(event: SeatEventMessage | undefined): number | undefined {
  if (event !== undefined && "seq" in event && typeof event.seq === "number") {
    return event.seq;
  }
  return undefined;
}

describe("subscribeEvents shared connection ordering", () => {
  test("the workers event reaches the group observer before the all observer's diverged notice", async () => {
    const world = await startedWorld();
    const peer = await hostPeer(world);
    peer.verb("subscribeEvents", { scope: "all" });
    peer.verb("subscribeEvents", { scope: "group", group: "workers" });
    await untilUnread(peer, 2);
    expect(peer.messages()).toHaveLength(2);

    const other = await spawnGroupedSeat(world, "other-1", "other");
    const worker = await spawnGroupedSeat(world, "worker-1", "workers");
    // The all stream: spawns flush immediately, so a full cap of non-workers output fills it.
    await overflowCycle(peer, other, worker, "y");

    const first = eventsRead(peer);
    const firstIndex = findWorkersAndDiverged(first);
    expect(firstIndex.outputIndex).toBeGreaterThanOrEqual(0);
    expect(firstIndex.divergedIndex).toBeGreaterThanOrEqual(0);
    expect(firstIndex.outputIndex).toBeLessThan(firstIndex.divergedIndex);
    const firstOutputSeq = seqOf(first[firstIndex.outputIndex]);
    const firstDivergedSeq = seqOf(first[firstIndex.divergedIndex]);
    if (firstOutputSeq === undefined || firstDivergedSeq === undefined) {
      throw new Error("expected the workers output and the diverged notice to carry a seq");
    }
    expect(firstOutputSeq).toBeLessThan(firstDivergedSeq);

    // A second overflow after the drain resets the drop state: the sequence keeps increasing.
    await overflowCycle(peer, other, worker, "z");

    const second = eventsRead(peer);
    const secondIndex = findWorkersAndDiverged(second);
    expect(secondIndex.outputIndex).toBeGreaterThanOrEqual(0);
    expect(secondIndex.divergedIndex).toBeGreaterThanOrEqual(0);
    expect(secondIndex.outputIndex).toBeLessThan(secondIndex.divergedIndex);
    const secondDivergedSeq = seqOf(second[secondIndex.divergedIndex]);
    if (secondDivergedSeq === undefined) {
      throw new Error("expected the second diverged notice to carry a seq");
    }
    expect(secondDivergedSeq).toBeGreaterThan(firstDivergedSeq);

    // A disconnect mid-delivery path: later events never reach the closed connection.
    peer.connection.hooks.closed();
    worker.process.emit(utf8("w"));
    other.process.emit(utf8("w"));
    await settled();
    expect(eventsRead(peer).some((event) => event.kind === "output")).toBe(false);
    await world.server.close();
  });
});
