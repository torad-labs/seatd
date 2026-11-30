import { describe, expect, test } from "bun:test";
import type { MemoryProcess } from "#features/seats/seat-launcher.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  createSeatWorld,
  exitsHeard,
  outputHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import { bytes, exitNaturally, frameOf, RESIZED_COLS, RESIZED_ROWS, screenSize } from "./_seats-fixtures.ts";

/*
 * What goes in and out of a live seat, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`): the program's output to the screen and its observers, the screen's replies back
 * to the program, and the keys, resizes and signals sent to it, with the seat's input turn held.
 */

const decoder = new TextDecoder();

/** A cursor-position query. The memory screen engine answers it with where its cursor stands. */
const DSR = "\u001b[6n";
const HOME_CURSOR_REPLY = "\u001b[1;1R";

/** How many writes reach the process when the held turn's key and the two queued ones all land. */
const KEYS_TYPED = 3;

function textOf(chunks: readonly Uint8Array[]): string[] {
  return chunks.map((chunk) => decoder.decode(chunk));
}

function typedInto(seatProcess: MemoryProcess): string[] {
  return textOf(seatProcess.written);
}

/** A seat's input turn that is held, as a closed-loop submit holds it, from once it started until `release`. */
interface HeldTurn {
  release(): void;
  readonly ended: Promise<void>;
}

async function holdTurn(world: SeatWorld, seat: SeatName): Promise<HeldTurn> {
  const gate = Promise.withResolvers<void>();
  let hasStarted = false;
  const ended = world.seatInput.exclusive(seat, () => {
    hasStarted = true;
    return gate.promise;
  });
  await until(() => hasStarted);
  return { release: () => gate.resolve(), ended };
}

describe("output", () => {
  test("flows to the seat's screen and its observers, and the screen's replies flow back as terminal replies", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    const seatProcess = world.processOf(seat);
    seatProcess.emit(bytes("hello "));
    seatProcess.emit(bytes(`world${DSR}`));
    expect(frameOf(world, seat.seat)?.split("\n")[0]).toBe("hello world");
    expect(outputHeard(watched)).toBe(`hello world${DSR}`);
    // The cursor stood after "hello world", on the first row.
    expect(typedInto(seatProcess)).toEqual(["\u001b[1;12R"]);
    expect(textOf(seatProcess.replies)).toEqual(["\u001b[1;12R"]);
  });

  test("the reply verb reaches the process as a terminal reply, never as input", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    expect(world.seats.reply(seat.seat, bytes(HOME_CURSOR_REPLY)).ok).toBe(true);
    expect(world.seats.writeNow(seat.seat, bytes("x")).ok).toBe(true);
    expect(typedInto(seatProcess)).toEqual([HOME_CURSOR_REPLY, "x"]);
    expect(textOf(seatProcess.replies)).toEqual([HOME_CURSOR_REPLY]);
    expect(world.seats.reply(seatNamed("eli-9"), bytes(HOME_CURSOR_REPLY))).toEqual({
      ok: false,
      error: { kind: "seatGone", seat: seatNamed("eli-9") },
    });
  });
});

describe("output the screen engine rejects", () => {
  test("a chunk the screen engine rejects resets the screen in place without killing the seat, and later output renders", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    const seatProcess = world.processOf(seat);
    seatProcess.emit(bytes("before"));
    expect(frameOf(world, seat.seat)?.split("\n")[0]).toBe("before");

    world.engines.breakNextFeed();
    seatProcess.emit(bytes("corrupt"));
    seatProcess.emit(bytes("recovered"));

    expect(seatProcess.signals).toEqual([]);
    expect(exitsHeard(watched)).toEqual([]);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    expect(frameOf(world, seat.seat)?.split("\n")[0]).toBe("recovered");
    expect(world.logger.lines().filter((line) => line.level === "error")).toEqual([
      {
        level: "error",
        message: "the screen parser rejected a chunk; resetting the screen",
        fields: { seat: seat.seat, parserError: "Error: parser rejected the chunk" },
      },
    ]);
  });

  test("if resetting the screen engine also fails, feeding stops while the seat process stays alive", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    const seatProcess = world.processOf(seat);
    world.engines.breakFeeds();
    world.engines.failNextCreate("out of memory");

    seatProcess.emit(bytes("corrupt"));
    seatProcess.emit(bytes("ignored after feed stopped"));

    expect(seatProcess.signals).toEqual([]);
    expect(exitsHeard(watched)).toEqual([]);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    expect(world.logger.errors()).toEqual([
      "the screen parser rejected a chunk; resetting the screen",
      "the screen could not be reset after a parser error; stopping screen feed",
    ]);
  });
});

describe("write, resize and signal", () => {
  test("reach a live seat's process, and its screen for a resize", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    expect(world.seats.write(seat.seat, bytes("ls\r"))).toEqual({ ok: true, value: undefined });
    expect(world.seats.resize(seat.seat, { cols: RESIZED_COLS, rows: RESIZED_ROWS }).ok).toBe(true);
    expect(world.seats.signal(seat.seat, "SIGINT").ok).toBe(true);
    expect(typedInto(seatProcess)).toEqual(["ls\r"]);
    expect(seatProcess.size).toEqual({ cols: RESIZED_COLS, rows: RESIZED_ROWS });
    expect(screenSize(world, seat.seat)).toEqual([RESIZED_COLS, RESIZED_ROWS]);
    expect(seatProcess.signals).toEqual(["SIGINT"]);
  });

  test("report a gone seat when it was never spawned or has exited", async () => {
    const world = createSeatWorld();
    const gone = { ok: false, error: { kind: "seatGone", seat: seatNamed("eli-1") } } as const;
    expect(world.seats.write(seatNamed("eli-1"), bytes("x"))).toEqual(gone);
    const seat = await exitNaturally(world, "eli-1");
    expect(world.seats.write(seat.seat, bytes("x"))).toEqual(gone);
    expect(world.seats.writeNow(seat.seat, bytes("x"))).toEqual(gone);
    expect(world.seats.resize(seat.seat, { cols: 10, rows: 10 })).toEqual(gone);
  });
});

describe("keys and the seat's input turn", () => {
  test("keys written while a submit holds the seat land after it, in the order written, and the submit's own go at once", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    const turn = await holdTurn(world, seat.seat);

    expect(world.seats.write(seat.seat, bytes("a"))).toEqual({ ok: true, value: undefined });
    expect(world.seats.writeNow(seat.seat, bytes("loop key")).ok).toBe(true);
    expect(world.seats.write(seat.seat, bytes("b")).ok).toBe(true);
    expect(typedInto(seatProcess)).toEqual(["loop key"]);

    turn.release();
    await turn.ended;
    await until(() => seatProcess.written.length === KEYS_TYPED);
    expect(typedInto(seatProcess)).toEqual(["loop key", "a", "b"]);
  });

  test("the terminal's replies are not held behind a submit's turn", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const seatProcess = world.processOf(seat);
    const turn = await holdTurn(world, seat.seat);

    seatProcess.emit(bytes(DSR));

    expect(typedInto(seatProcess)).toEqual([HOME_CURSOR_REPLY]);
    turn.release();
    await turn.ended;
  });
});

describe("keys and another seat's input turn, or a seat that ends", () => {
  test("keys to another seat do not wait for this seat's turn", async () => {
    const world = createSeatWorld();
    const held = await world.spawned(spawnRequest("eli-1"));
    const other = await world.spawned(spawnRequest("eli-2"));
    const turn = await holdTurn(world, held.seat);

    expect(world.seats.write(other.seat, bytes("elsewhere")).ok).toBe(true);

    expect(typedInto(world.processOf(other))).toEqual(["elsewhere"]);
    expect(typedInto(world.processOf(held))).toEqual([]);
    turn.release();
    await turn.ended;
  });

  test("keys queued for a seat that ends before their turn are dropped, never typed into its successor", async () => {
    const world = createSeatWorld();
    const first = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(first.seat);
    const turn = await holdTurn(world, first.seat);
    expect(world.seats.write(first.seat, bytes("for the first")).ok).toBe(true);

    world.processOf(first).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    const second = await world.spawned(spawnRequest("eli-1"));
    turn.release();
    await turn.ended;
    expect(world.seats.write(second.seat, bytes("for the second")).ok).toBe(true);
    await until(() => world.processOf(second).written.length > 0);

    expect(typedInto(world.processOf(first))).toEqual([]);
    expect(typedInto(world.processOf(second))).toEqual(["for the second"]);
  });
});
