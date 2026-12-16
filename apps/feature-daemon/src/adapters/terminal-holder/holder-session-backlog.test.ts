import { describe, expect, test } from "bun:test";
import { MAX_FRAME_DATA_BYTES, MAX_HOLDER_FRAME_BYTES } from "@seatd/holder-protocol/holder-protocol";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import { ok } from "#kernel/result.ts";
import {
  CHECKPOINT_GRID,
  createFakeSocket,
  type FakeSocket,
  liveSession,
  SPAWN_REQUEST,
  WELCOME,
} from "./_holder-session-world.ts";
import { connectionOf } from "./holder-connection.ts";
import { flush } from "./holder-session-state.ts";

const encoder = new TextEncoder();
const CHUNK_BYTES = 16_384;
const WRITES_TRIED = 1024;
const FILL_PERIOD = 251;
const RESIZES_TRIED = 5000;
const COLS_BASE = 80;
const COLS_SPREAD = 100;
const OVER_ONE_FRAME: number = MAX_HOLDER_FRAME_BYTES + 1;
const TAKEN: WriteOutcome = ok();

/** A live session over `fake`, and the connection a daemon would write through. */
function connect(fake: FakeSocket): ReturnType<typeof liveSession> & {
  readonly connection: ReturnType<typeof connectionOf>;
} {
  const live = liveSession(fake);
  return { ...live, connection: connectionOf(live.session, { welcome: WELCOME, held: [] }) };
}

function stalled(): FakeSocket {
  const fake = createFakeSocket();
  fake.writeBehavior = "backpressured";
  return fake;
}

describe("a holder that is not reading its socket", () => {
  test("input is taken up to a bound and refused after it, and what was taken goes once, in order, when it reads", () => {
    const fake = stalled();
    const { session, logger, connection } = connect(fake);

    const answers = Array.from({ length: WRITES_TRIED }, (_, index) =>
      connection.write(1, new Uint8Array(CHUNK_BYTES).fill(index % FILL_PERIOD)),
    );
    const taken = answers.filter((answer) => answer.ok).length;

    expect(session.unsentBytes).toBeLessThanOrEqual(MAX_HOLDER_FRAME_BYTES);
    expect(session.unsent.reduce((sum, frame) => sum + frame.byteLength, 0)).toBe(session.unsentBytes);
    expect(taken).toBeGreaterThan(0);
    expect(taken).toBeLessThan(answers.length);
    expect(answers.slice(0, taken).every((answer) => answer.ok)).toBe(true);
    expect(answers.slice(taken).every((answer) => !answer.ok && answer.error === "holderBacklogged")).toBe(
      true,
    );
    expect(logger.lines().filter((line) => line.message.includes("is not taking frames"))).toHaveLength(1);

    fake.writeBehavior = "full";
    flush(session);
    expect(fake.written.map((frame) => frame.at(-1))).toEqual(
      Array.from({ length: taken }, (_, index) => index % FILL_PERIOD),
    );
    expect(session.unsentBytes).toBe(0);
    expect(connection.write(1, encoder.encode("again"))).toEqual(TAKEN);
  });
});

describe("a holder that is not reading its socket, and what it is asked", () => {
  test("a single full frame still goes when nothing waits ahead of it, and the next write is refused", () => {
    const { connection } = connect(stalled());

    expect(connection.write(1, new Uint8Array(MAX_FRAME_DATA_BYTES))).toEqual(TAKEN);
    expect(connection.write(1, encoder.encode("next"))).toEqual({ ok: false, error: "holderBacklogged" });
  });

  test("a write more than one frame holds is refused, not dropped behind a success", () => {
    const fake = createFakeSocket();
    const { connection } = connect(fake);

    expect(connection.write(1, new Uint8Array(OVER_ONE_FRAME))).toEqual({ ok: false, error: "tooLarge" });
    expect(fake.written).toHaveLength(0);
  });

  test("a spawn that cannot be queued answers at once, and a checkpoint is skipped", async () => {
    const { session, connection } = connect(stalled());
    connection.write(1, new Uint8Array(MAX_FRAME_DATA_BYTES));
    const queued = session.unsent.length;

    const spawned = await connection.spawn(SPAWN_REQUEST);
    connection.checkpoint(1, { offset: 0, size: CHECKPOINT_GRID, screen: encoder.encode("ABC") });

    expect(spawned).toMatchObject({ ok: false });
    expect(session.spawns.size).toBe(0);
    expect(session.unsent).toHaveLength(queued);
  });
});

describe("a holder whose connection fails while frames are handed over", () => {
  test("a socket that throws on the write ends the connection and the write is uncertain, not refused and not taken", () => {
    const fake = createFakeSocket();
    fake.writeBehavior = "throw";
    const { session, disconnected, connection } = connect(fake);

    expect(connection.write(1, encoder.encode("maybe"))).toEqual({ ok: false, error: "holderLost" });
    expect(session.phase.kind).toBe("ended");
    expect(disconnected).toHaveLength(1);
    expect(connection.write(1, encoder.encode("later"))).toEqual({ ok: false, error: "holderDetached" });
  });

  test("a socket that answers -1 is uncertain the same way", () => {
    const fake = createFakeSocket();
    fake.writeBehavior = "minus-one";
    const { connection } = connect(fake);

    expect(connection.write(1, encoder.encode("maybe"))).toEqual({ ok: false, error: "holderLost" });
  });

  test("a write taken behind backpressure is admitted, and a failure when it drains loses it with the connection, never replays it", () => {
    const fake = stalled();
    const { session, logger, disconnected, connection } = connect(fake);

    expect(connection.write(1, encoder.encode("queued"))).toEqual(TAKEN);
    fake.writeBehavior = "throw";
    flush(session);

    expect(session.phase.kind).toBe("ended");
    expect(session.unsent).toHaveLength(0);
    expect(disconnected).toHaveLength(1);
    expect(logger.lines().some((line) => line.message.includes("they are not sent again"))).toBe(true);
    expect(fake.written).toHaveLength(0);
  });
});

describe("what a holder that stays stalled may be asked of", () => {
  test("small control frames pass the bound by a little, and more than that ends the connection as lost", () => {
    const { session, disconnected, logger, connection } = connect(stalled());
    connection.write(1, new Uint8Array(MAX_FRAME_DATA_BYTES));

    connection.resize(1, CHECKPOINT_GRID);
    expect(session.phase.kind).toBe("live");
    for (let index = 0; index < RESIZES_TRIED && session.phase.kind === "live"; index += 1) {
      connection.resize(1, { cols: COLS_BASE + (index % COLS_SPREAD), rows: CHECKPOINT_GRID.rows });
    }

    expect(session.phase.kind).toBe("ended");
    expect(session.unsentBytes).toBe(0);
    expect(disconnected).toMatchObject([{ kind: "lost" }]);
    expect(logger.lines().some((line) => line.level === "warn" && line.message.includes("never took"))).toBe(
      true,
    );
  });

  test("it says what a write would meet without sending anything: taken, too large, backlogged, then detached", () => {
    const { session, connection } = connect(stalled());

    expect(connection.inputRefusal?.(1)).toBeUndefined();
    expect(connection.inputRefusal?.(MAX_FRAME_DATA_BYTES + 1)).toBe("tooLarge");
    connection.write(1, new Uint8Array(MAX_FRAME_DATA_BYTES));
    const queued = session.unsent.length;
    expect(connection.inputRefusal?.(1)).toBe("holderBacklogged");
    connection.detach();
    expect(connection.inputRefusal?.(1)).toBe("holderDetached");
    expect(session.unsent.length).toBeGreaterThanOrEqual(queued);
  });

  test("the check and the write agree where the bytes fit the limit and their frame does not", () => {
    const { session, connection } = connect(stalled());
    connection.write(1, new Uint8Array(CHUNK_BYTES));
    const room = MAX_HOLDER_FRAME_BYTES - session.unsentBytes;
    const frameOverhead = MAX_HOLDER_FRAME_BYTES - MAX_FRAME_DATA_BYTES;

    expect(connection.inputRefusal?.(room - frameOverhead)).toBeUndefined();
    expect(connection.inputRefusal?.(room - frameOverhead + 1)).toBe("holderBacklogged");
    expect(connection.inputRefusal?.(room)).toBe("holderBacklogged");
    expect(connection.write(1, new Uint8Array(room))).toEqual({ ok: false, error: "holderBacklogged" });
    expect(connection.write(1, new Uint8Array(room - frameOverhead))).toEqual(TAKEN);
    expect(session.unsentBytes).toBe(MAX_HOLDER_FRAME_BYTES);
  });
});
