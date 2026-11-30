import { beforeEach, describe, expect, test } from "bun:test";
import { CANONICAL, createHarness, decoder, encoder, type Harness, seatNamed } from "./_screen-harness.ts";

const ACTIVITY_TEST_STEP_MS = 100;
const seat = seatNamed("builder-a");
let harness: Harness;

beforeEach(() => {
  harness = createHarness(seat);
  harness.screens.open(seat, CANONICAL);
});

describe("the chunk path", () => {
  test("output reaches the events port once per chunk, as the bytes that arrived", () => {
    const chunk = encoder.encode("hello");
    harness.screens.feed(seat, chunk);
    expect(harness.outputs).toHaveLength(1);
    expect(harness.outputs[0]?.seat).toBe(seat);
    expect(harness.outputs[0]?.bytes).toBe(chunk);
  });

  test("an empty chunk is not published and does not touch the screen", () => {
    harness.screens.feed(seat, new Uint8Array(0));
    expect(harness.outputs).toHaveLength(0);
    expect(harness.frameOf()).toBe("\n\n\n\n");
  });

  test("the engine's query replies come back from feed", () => {
    const replies = harness.feed("hi\u001b[6n");
    expect(decoder.decode(replies)).toBe("\u001b[1;3R");
  });

  test("a chunk with no query returns no replies", () => {
    expect(harness.feed("hi").length).toBe(0);
  });

  test("text is parsed into the frame", () => {
    harness.feed("one\r\ntwo");
    expect(harness.frameOf()).toBe("one\ntwo\n\n\n");
  });

  test("a chunk for a closed screen is dropped and logged, not thrown", () => {
    harness.screens.close(seat);
    expect(harness.feed("late").length).toBe(0);
    expect(harness.warnings.map((line) => line.message)).toEqual(["chunk for a seat with no screen"]);
  });
});

describe("the per-turn hash", () => {
  test("damage publishes one hash change, once the turn's deferred work runs", () => {
    harness.feed("hello");
    expect(harness.hashes).toHaveLength(0);
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(1);
    expect(harness.hashes[0]?.seat).toBe(seat);
  });

  test("many chunks in one turn publish one hash change", () => {
    harness.feed("a");
    harness.feed("b");
    harness.feed("c");
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(1);
  });

  test("the published hash is the hash readFrame reports with the frame", () => {
    harness.feed("hello");
    harness.clock.runDeferred();
    expect(harness.hashes[0]?.hash).toBe(harness.hashOf());
  });

  test("an undamaged chunk publishes nothing", () => {
    harness.feed("hello");
    harness.clock.runDeferred();
    harness.hashes.length = 0;
    // A cursor-position query answers the seat without changing a visible cell.
    harness.feed("\u001b[6n");
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(0);
  });

  test("a chunk that redraws the same text publishes nothing", () => {
    harness.feed("hello");
    harness.clock.runDeferred();
    harness.hashes.length = 0;
    harness.feed("\u001b[1;1Hhello");
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(0);
  });

  test("each new frame publishes its own hash change", () => {
    harness.feed("one");
    harness.clock.runDeferred();
    harness.feed("\r\ntwo");
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(2);
    expect(harness.hashes[0]?.hash).not.toBe(harness.hashes[1]?.hash);
  });

  test("a screen closed before the flush publishes nothing", () => {
    harness.feed("hello");
    harness.screens.close(seat);
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(0);
  });
});

describe("readFrame", () => {
  test("the frame is read as it stands, before the turn's hash is published", () => {
    harness.feed("hello");
    expect(harness.frameOf()).toBe("hello\n\n\n\n");
    expect(harness.hashes).toHaveLength(0);
  });

  test("the hash moves with the frame and stays with a redraw of it", () => {
    harness.feed("hello");
    const first = harness.hashOf();
    harness.feed("\u001b[1;1Hhello");
    expect(harness.hashOf()).toBe(first);
    harness.feed("\r\nmore");
    expect(harness.hashOf()).not.toBe(first);
  });

  test("an unknown seat is a failure, not a throw", () => {
    const reading = harness.screens.readFrame(seatNamed("nobody"));
    expect(!reading.ok && reading.error).toEqual({ kind: "noScreen", seat: seatNamed("nobody") });
  });
});

describe("readCells", () => {
  test("the cells are the frame's own, row for row and column for column", () => {
    harness.feed("hello\r\nworld");
    const reading = harness.screens.readCells(seat);
    if (!reading.ok) {
      throw new Error("expected cells");
    }
    const rows = reading.value;
    const text = rows.map((row) => row.map((cell) => cell.chars || " ").join(""));
    expect(text.map((row) => row.trimEnd())).toEqual(harness.frameOf().split("\n").slice(0, CANONICAL.rows));
    expect(rows.every((row) => row.length === CANONICAL.cols)).toBe(true);
  });

  test("an unknown seat is a failure, not a throw", () => {
    const reading = harness.screens.readCells(seatNamed("nobody"));
    expect(!reading.ok && reading.error).toEqual({ kind: "noScreen", seat: seatNamed("nobody") });
  });
});

describe("resize", () => {
  test("the frame follows the new grid", () => {
    harness.feed("one\r\ntwo");
    harness.screens.resize(seat, { cols: 20, rows: 2 });
    expect(harness.frameOf()).toBe("one\ntwo\n");
  });

  test("a resize publishes the new hash on the next turn", () => {
    harness.feed("one");
    harness.clock.runDeferred();
    harness.hashes.length = 0;
    harness.screens.resize(seat, { cols: 20, rows: 2 });
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(1);
  });

  test("a resize of an unknown seat is logged, not thrown", () => {
    harness.screens.resize(seatNamed("nobody"), { cols: 20, rows: 2 });
    expect(harness.warnings.map((line) => line.message)).toEqual(["resize for a seat with no screen"]);
  });
});

describe("open and close", () => {
  test("opening a second screen for a live seat is a bug", () => {
    expect(() => harness.screens.open(seat, CANONICAL)).toThrow();
  });

  test("closing a seat with no screen does nothing", () => {
    expect(() => harness.screens.close(seatNamed("nobody"))).not.toThrow();
  });

  test("a seat reopened after a close starts blank", () => {
    harness.feed("hello");
    harness.screens.close(seat);
    harness.screens.open(seat, CANONICAL);
    expect(harness.frameOf()).toBe("\n\n\n\n");
  });
});

describe("observed terminal activity", () => {
  test("cursor-only output counts as activity while empty input and replay do not", () => {
    const activityHarness = createHarness(seat);
    activityHarness.screens.open(seat, CANONICAL);
    const openedAt = activityHarness.clock.now();
    activityHarness.clock.advance(ACTIVITY_TEST_STEP_MS);
    activityHarness.feed("");
    expect(activityHarness.screens.activityOf(seat)).toEqual({ openedAt, lastOutputAt: undefined });
    activityHarness.feed("\u001b[H");
    expect(activityHarness.screens.activityOf(seat)).toEqual({
      openedAt,
      lastOutputAt: activityHarness.clock.now(),
    });
    activityHarness.clock.advance(ACTIVITY_TEST_STEP_MS);
    activityHarness.screens.restore(seat, {
      size: CANONICAL,
      steps: [{ kind: "output", bytes: encoder.encode("replayed") }],
    });
    expect(activityHarness.screens.activityOf(seat)).toEqual({
      openedAt: activityHarness.clock.now(),
      lastOutputAt: undefined,
    });
    activityHarness.screens.close(seat);
    expect(activityHarness.screens.activityOf(seat)).toBeUndefined();
  });

  test("a throwing revision listener on one seat is isolated and healthy seats still flush", () => {
    const other = seatNamed("builder-b");
    harness.screens.open(other, CANONICAL);
    harness.screens.watchRevision(seat, () => {
      throw new Error("broken viewport watcher");
    });
    const healthyRevisions: number[] = [];
    harness.screens.watchRevision(other, (revision) => healthyRevisions.push(revision));

    harness.feed("bad seat output");
    harness.screens.feed(other, encoder.encode("healthy output"));
    expect(() => harness.clock.runDeferred()).not.toThrow();

    expect(healthyRevisions).toEqual([1]);
    expect(harness.hashes.some((entry) => entry.seat === other)).toBe(true);
    expect(harness.errors.map((entry) => entry.message)).toContain("a screen revision listener threw");
  });
});
