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
  test("a known refusal is immediate both inside and outside a submit turn and never records a write", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    const recorded: string[] = [];

    seatProcess.refuseInput("holderUnreachable");
    const refused = world.seats.write(seat.seat, bytes("during"), {
      beforeTyping: () => recorded.push("attributed"),
    });
    const turn = await holdTurn(world, seat.seat);
    const queued = world.seats.write(seat.seat, bytes("behind submit"), {
      beforeTyping: () => recorded.push("queued"),
    });
    seatProcess.refuseInput(undefined);
    turn.release();
    await turn.ended;
    expect(queued).toEqual(refused);
    expect(typedInto(seatProcess)).toEqual([]);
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
});

describe("keys queued behind a submit, and a record of the write", () => {
  test("each queued write records its own refusal or uncertainty and neither replays after a successful key", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    const received: string[] = [];
    for (const [reason, detail] of [
      ["holderUnreachable", "were refused by the terminal and not sent"],
      ["holderLost", "is uncertain; not retrying"],
    ] as const) {
      const turn = await holdTurn(world, seat.seat);
      expect(world.seats.write(seat.seat, bytes("queued")), reason).toEqual({ ok: true, value: undefined });
      seatProcess.refuseInput(reason);
      turn.release();
      await turn.ended;
      await until(() => world.logger.lines().some((line) => line.message.includes(detail)));
      seatProcess.refuseInput(undefined);
      expect(world.seats.write(seat.seat, bytes("after")).ok, reason).toBe(true);
      received.push("after");
      expect(typedInto(seatProcess), reason).toEqual(received);
    }
  });

  test("a journal failure blocks only that write; immediate keys still report acceptance or backpressure", async () => {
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
