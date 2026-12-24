import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { SpawnedSeat } from "#features/seats/seat-service-deps.port.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";

/*
 * A signal sent to a seat's leader by name, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`), on a memory host where each process the launcher starts is a life of its pid. The signal goes to
 * the life recorded as the leader, so a process that took the number after the leader ended is never signalled, and a
 * leader whose life cannot be confirmed is sent nothing.
 */

interface Leader {
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly seat: SpawnedSeat;
}

async function seatOnMemoryHost(): Promise<Leader> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ lives });
  const seat = await world.spawned(spawnRequest("eli-1"));
  return { world, lives, seat };
}

describe("a signal to a live seat's leader", () => {
  test("signals only a live owner, not an unknown seat or the same seat after kill", async () => {
    const { world, lives, seat } = await seatOnMemoryHost();
    expect(world.seats.signalLeader(seatNamed("nobody"), "SIGTERM").ok).toBe(false);
    const answer = world.seats.signalLeader(seat.seat, "SIGUSR1");

    expect(answer).toEqual({ ok: true, value: "sent" });
    expect(lives.sent).toEqual([{ target: "process", id: seat.pid, signal: "SIGUSR1" }]);
    await world.seats.kill(seat.seat);
    const sentBefore = lives.sent.length;

    expect(world.seats.signalLeader(seat.seat, "SIGTERM").ok).toBe(false);
    expect(lives.sent).toHaveLength(sentBefore);
  });

  test("an obscured leader is unknown; after it ends the same pid is gone even when reused", async () => {
    const { world, lives, seat } = await seatOnMemoryHost();
    lives.obscure(seat.pid);

    expect(world.seats.signalLeader(seat.seat, "SIGTERM")).toEqual({ ok: true, value: "unknown" });
    expect(lives.sent).toEqual([]);
    lives.reveal(seat.pid);
    world.processOf(seat).loseReports();
    lives.end(seat.pid);

    expect(world.seats.signalLeader(seat.seat, "SIGTERM")).toEqual({ ok: true, value: "gone" });
    expect(lives.sent).toEqual([]);
    const neighbor = lives.run(seat.pid);

    const answer = world.seats.signalLeader(seat.seat, "SIGKILL");

    expect(answer).toEqual({ ok: true, value: "gone" });
    expect(lives.sent).toEqual([]);
    expect(lives.lifeOf(neighbor.pid)).toEqual({ kind: "known", value: neighbor });
  });

  test("is sent nothing where the seat's leader has no recorded life", async () => {
    const world = createSeatWorld({});
    const seat = await world.spawned(spawnRequest("eli-1"));

    expect(world.seats.signalLeader(seat.seat, "SIGTERM")).toEqual({ ok: true, value: "unknown" });
  });
});
