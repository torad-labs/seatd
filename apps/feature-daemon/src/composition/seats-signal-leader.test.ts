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
  test("is sent to the life recorded as its leader, and to nothing else", async () => {
    const { world, lives, seat } = await seatOnMemoryHost();

    const answer = world.seats.signalLeader(seat.seat, "SIGUSR1");

    expect(answer).toEqual({ ok: true, value: "sent" });
    expect(lives.sent).toEqual([{ target: "process", id: seat.pid, signal: "SIGUSR1" }]);
  });

  test("says the leader is gone when it ended and sends nothing", async () => {
    const { world, lives, seat } = await seatOnMemoryHost();
    world.processOf(seat).loseReports();
    lives.end(seat.pid);

    expect(world.seats.signalLeader(seat.seat, "SIGTERM")).toEqual({ ok: true, value: "gone" });
    expect(lives.sent).toEqual([]);
  });

  test("never reaches a process that took the leader's number after it ended unheard", async () => {
    const { world, lives, seat } = await seatOnMemoryHost();
    world.processOf(seat).loseReports();
    lives.end(seat.pid);
    const neighbor = lives.run(seat.pid);

    const answer = world.seats.signalLeader(seat.seat, "SIGKILL");

    expect(answer).toEqual({ ok: true, value: "gone" });
    expect(lives.sent).toEqual([]);
    expect(lives.lifeOf(neighbor.pid)).toEqual({ kind: "known", value: neighbor });
  });

  test("is sent nothing when the host cannot say which process has the number", async () => {
    const { world, lives, seat } = await seatOnMemoryHost();
    lives.obscure(seat.pid);

    expect(world.seats.signalLeader(seat.seat, "SIGTERM")).toEqual({ ok: true, value: "unknown" });
    expect(lives.sent).toEqual([]);
  });

  test("is sent nothing where the seat's leader has no recorded life", async () => {
    const world = createSeatWorld({});
    const seat = await world.spawned(spawnRequest("eli-1"));

    expect(world.seats.signalLeader(seat.seat, "SIGTERM")).toEqual({ ok: true, value: "unknown" });
  });
});

describe("a signal to a seat that is not running", () => {
  test("is refused as a seat that is gone, for a name no seat has", async () => {
    const { world } = await seatOnMemoryHost();

    expect(world.seats.signalLeader(seatNamed("nobody"), "SIGTERM").ok).toBe(false);
  });

  test("is refused as a seat that is gone, once the seat was killed", async () => {
    const { world, lives, seat } = await seatOnMemoryHost();
    await world.seats.kill(seat.seat);
    const sentBefore = lives.sent.length;

    expect(world.seats.signalLeader(seat.seat, "SIGTERM").ok).toBe(false);
    expect(lives.sent).toHaveLength(sentBefore);
  });
});
