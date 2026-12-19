import { describe, expect, test } from "bun:test";
import type { ScopedSeatEvent } from "#features/events/event.types.ts";
import { parseSeatGroup } from "#kernel/seat-group.ts";
import { utf8 } from "./_connection-peer.ts";
import { liveSeat, seatNamed, startedWorld } from "./_connection-world.ts";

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
