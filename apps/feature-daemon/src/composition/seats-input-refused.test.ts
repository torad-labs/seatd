import { describe, expect, test } from "bun:test";
import { holdTurn, typedInto } from "./_seat-input-turn.ts";
import { createSeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { bytes } from "./_seats-fixtures.ts";

/*
 * Keys to a live seat whose terminal takes no input (its holder is away or not reading), over the real seat service
 * as the daemon root wires it: what the caller is told, what the terminal receives, and that a refused key is neither
 * recorded as typed nor typed later.
 */

describe("keys to a seat whose terminal takes no input", () => {
  test("typed at once, they are refused with the reason, nothing reaches the terminal, and a record of the write is not made", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    const recorded: string[] = [];

    seatProcess.refuseInput("holderUnreachable");
    const refused = world.seats.write(seat.seat, bytes("during"), {
      beforeTyping: () => recorded.push("attributed"),
    });
    seatProcess.refuseInput(undefined);
    const taken = world.seats.write(seat.seat, bytes("after"), {
      beforeTyping: () => recorded.push("attributed"),
    });

    expect(refused).toEqual({
      ok: false,
      error: { kind: "inputRefused", seat: seat.seat, reason: "holderUnreachable" },
    });
    expect(taken).toEqual({ ok: true, value: undefined });
    expect(typedInto(seatProcess)).toEqual(["after"]);
    expect(recorded).toEqual(["attributed"]);
  });

  test("queued behind a submit while the terminal is known to refuse them, they are refused at once and never typed when it returns", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    const turn = await holdTurn(world, seat.seat);

    seatProcess.refuseInput("holderUnreachable");
    const refused = world.seats.write(seat.seat, bytes("during"));
    seatProcess.refuseInput(undefined);
    turn.release();
    await turn.ended;
    expect(world.seats.write(seat.seat, bytes("after")).ok).toBe(true);
    await until(() => seatProcess.written.length > 0);

    expect(refused).toMatchObject({
      ok: false,
      error: { kind: "inputRefused", reason: "holderUnreachable" },
    });
    expect(typedInto(seatProcess)).toEqual(["after"]);
  });
});

describe("keys queued behind a submit, and a record of the write", () => {
  test.each([
    { reason: "holderUnreachable", detail: "were refused by the terminal and not sent" },
    { reason: "holderLost", detail: "is uncertain; not retrying" },
  ] as const)("queued keys are not retried and the log distinguishes $reason", async ({ reason, detail }) => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    const turn = await holdTurn(world, seat.seat);

    const admitted = world.seats.write(seat.seat, bytes("queued"));
    seatProcess.refuseInput(reason);
    turn.release();
    await turn.ended;
    await until(() => world.logger.lines().some((line) => line.message.includes(detail)));
    seatProcess.refuseInput(undefined);
    expect(world.seats.write(seat.seat, bytes("after")).ok).toBe(true);

    expect(admitted).toEqual({ ok: true, value: undefined });
    expect(typedInto(seatProcess)).toEqual(["after"]);
  });

  test("a record of the write that throws stops it before any byte is sent", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);

    expect(() =>
      world.seats.write(seat.seat, bytes("unrecorded"), {
        beforeTyping: () => {
          throw new Error("the journal is unavailable");
        },
      }),
    ).toThrow("the journal is unavailable");

    expect(typedInto(seatProcess)).toEqual([]);
  });

  test("a write that was taken by the terminal at once, and a later submit key refused, answers each for itself", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);

    expect(world.seats.writeNow(seat.seat, bytes("one")).ok).toBe(true);
    seatProcess.refuseInput("holderBacklogged");
    const refused = world.seats.writeNow(seat.seat, bytes("two"));

    expect(refused).toEqual({
      ok: false,
      error: { kind: "inputRefused", seat: seat.seat, reason: "holderBacklogged" },
    });
    expect(typedInto(seatProcess)).toEqual(["one"]);
  });
});
