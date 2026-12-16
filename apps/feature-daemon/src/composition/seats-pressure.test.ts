import { describe, expect, test } from "bun:test";
import type { RespawnChange } from "#features/seats/seat.service.ts";
import type { Result } from "#kernel/result.ts";
import { holdTurn } from "./_seat-input-turn.ts";
import { createSeatWorld, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { bytes } from "./_seats-fixtures.ts";

/*
 * What pressure cost a seat's run, over the real seat service as the daemon root wires it: input its terminal refused,
 * counted by reason wherever the refusal is decided (refused at once, known before anything was sent, or queued keys
 * refused once their turn came), whether a keystroke would be refused right now, and how often the terminal holder
 * dropped the seat's output. What `status` reports of a seat under pressure is read from here.
 */

const NO_CHANGE: RespawnChange = {
  argv: undefined,
  workDir: undefined,
  env: undefined,
  unsetEnv: undefined,
  shouldRemainOnExit: undefined,
  outputLog: undefined,
  requester: spawnRequest("eli-1").requester,
};

function refusedOf(world: SeatWorld, seat: Parameters<SeatWorld["seats"]["pressure"]>[0]): object {
  return Object.fromEntries(world.seats.pressure(seat)?.inputRefused ?? []);
}

describe("the input a seat's run lost", () => {
  test("a seat that nothing pressed reads as quiet", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    unwrapTaken(world.seats.writeNow(seat.seat, bytes("typed")));

    expect(world.seats.pressure(seat.seat)).toEqual({
      inputBlocked: undefined,
      inputRefused: new Map(),
      outputGaps: 0,
    });
  });

  test("input refused now is named while it lasts, and the refusals stay counted by reason once it passes", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);

    seatProcess.refuseInput("holderBacklogged");
    expect(world.seats.pressure(seat.seat)?.inputBlocked).toBe("holderBacklogged");
    expect(world.seats.writeNow(seat.seat, bytes("one")).ok).toBe(false);
    expect(world.seats.write(seat.seat, bytes("two")).ok).toBe(false);
    seatProcess.refuseInput("holderUnreachable");
    expect(world.seats.writeNow(seat.seat, bytes("three")).ok).toBe(false);
    seatProcess.refuseInput(undefined);
    unwrapTaken(world.seats.writeNow(seat.seat, bytes("four")));

    expect(world.seats.pressure(seat.seat)?.inputBlocked).toBeUndefined();
    expect(refusedOf(world, seat.seat)).toEqual({ holderBacklogged: 2, holderUnreachable: 1 });
  });

  test("keys accepted behind a submit and refused once their turn came are counted, though the caller was told ok", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    const turn = await holdTurn(world, seat.seat);

    unwrapTaken(world.seats.write(seat.seat, bytes("queued")));
    seatProcess.refuseInput("holderLost");
    turn.release();
    await turn.ended;
    await until(() => world.seats.pressure(seat.seat)?.inputRefused.size === 1);

    expect(refusedOf(world, seat.seat)).toEqual({ holderLost: 1 });
  });

  test("a terminal reply the terminal refused is not counted as refused input", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    world.processOf(seat).refuseInput("holderBacklogged");

    expect(world.seats.reply(seat.seat, bytes("\u001b[1;1R")).ok).toBe(false);

    expect(refusedOf(world, seat.seat)).toEqual({});
  });
});

describe("the output a seat's run lost, and a run's start", () => {
  test("each drop of output the holder reports is counted", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);

    seatProcess.dropOutput();
    seatProcess.dropOutput();

    expect(world.seats.pressure(seat.seat)?.outputGaps).toBe(2);
  });

  test("a new run of the seat starts from nothing", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    seatProcess.refuseInput("holderBacklogged");
    expect(world.seats.writeNow(seat.seat, bytes("refused")).ok).toBe(false);
    seatProcess.dropOutput();

    const respawned = await world.seats.respawn(seat.seat, NO_CHANGE);
    if (!respawned.ok) {
      throw new Error(`respawn refused: ${JSON.stringify(respawned.error)}`);
    }

    expect(world.seats.pressure(seat.seat)).toEqual({
      inputBlocked: undefined,
      inputRefused: new Map(),
      outputGaps: 0,
    });
  });

  test("a seat the daemon holds no run of has no pressure to read", () => {
    const world = createSeatWorld();
    expect(world.seats.pressure(spawnRequest("never-spawned").seat)).toBeUndefined();
  });
});

function unwrapTaken(written: Result<void, unknown>): void {
  if (!written.ok) {
    throw new Error("the terminal refused a write the test expected it to take");
  }
}
