import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_CAPTURE_LINES } from "@seatd/protocol/verb-capture";
import { seatNamed } from "#kernel/_seat-names.ts";
import { CANONICAL, createHarness, decoder, encoder, type Harness } from "./_screen-harness.ts";

const ACTIVITY_TEST_STEP_MS = 100;
const seat = seatNamed("builder-a");
let harness: Harness;

beforeEach(() => {
  harness = createHarness(seat);
  harness.screens.open(seat, CANONICAL);
});

describe("the per-turn hash", () => {
  test("every chunk streams immediately, but only the final frame's hash is published at flush", () => {
    const chunk = encoder.encode("one");
    expect(harness.screens.feed(seat, chunk)).toHaveLength(0);
    expect(harness.outputs).toHaveLength(1);
    expect(harness.outputs[0]?.seat).toBe(seat);
    expect(harness.outputs[0]?.bytes).toBe(chunk);
    expect(harness.frameOf()).toBe("one\n\n\n\n");
    harness.feed("\r\n");
    harness.feed("two");
    expect(harness.frameOf()).toBe("one\ntwo\n\n\n");
    expect(harness.outputs).toEqual([
      { seat, bytes: chunk },
      { seat, bytes: encoder.encode("\r\n") },
      { seat, bytes: encoder.encode("two") },
    ]);
    expect(harness.hashes).toHaveLength(0);
    harness.clock.runDeferred();
    expect(harness.hashes).toEqual([{ seat, hash: harness.hashOf() }]);
  });

  test("a query gets its reply and a redraw keeps the hash, with no publication until content changes", () => {
    harness.feed("hello");
    const first = harness.hashOf();
    harness.clock.runDeferred();
    expect(decoder.decode(harness.feed("\u001b[6n"))).toBe("\u001b[1;6R");
    harness.clock.runDeferred();
    expect(harness.hashes).toEqual([{ seat, hash: first }]);
    harness.feed("\u001b[1;1Hhello");
    expect(harness.hashOf()).toBe(first);
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(1);
    harness.feed("\r\nmore");
    const second = harness.hashOf();
    expect(second).not.toBe(first);
    harness.clock.runDeferred();
    expect(harness.hashes).toEqual([
      { seat, hash: first },
      { seat, hash: second },
    ]);
  });
});

describe("reading a screen", () => {
  test("an unknown seat fails reads and warns on resize without touching a live screen", () => {
    const unknown = seatNamed("nobody");
    const missing = { ok: false, error: { kind: "noScreen", seat: unknown } } as const;
    expect(harness.screens.readFrame(unknown)).toEqual(missing);
    expect(harness.screens.readCells(unknown)).toEqual(missing);
    expect(harness.screens.paint(unknown, CANONICAL)).toEqual(missing);
    harness.screens.resize(unknown, { cols: 20, rows: 2 });
    expect(harness.warnings.map((line) => line.message)).toEqual(["resize for a seat with no screen"]);
    expect(harness.screens.sizeOf(seat)).toEqual(CANONICAL);
    harness.screens.freeze(unknown);
    expect(harness.screens.capture(unknown, DEFAULT_CAPTURE_LINES).ok).toBe(false);
  });

  test("cells and frame follow the resized grid immediately, its hash only on the next turn", () => {
    harness.feed("one\r\ntwo");
    harness.clock.runDeferred();
    harness.hashes.length = 0;
    const small = { cols: 20, rows: 2 };
    for (const size of [CANONICAL, small]) {
      harness.screens.resize(seat, size);
      const reading = harness.screens.readCells(seat);
      if (!reading.ok) {
        throw new Error("expected cells");
      }
      const rows = reading.value;
      const text = rows.map((row) =>
        row
          .map((cell) => cell.chars || " ")
          .join("")
          .trimEnd(),
      );
      expect(text).toEqual(harness.frameOf().split("\n").slice(0, size.rows));
      expect(rows.every((row) => row.length === size.cols)).toBe(true);
    }
    expect(harness.frameOf()).toBe("one\ntwo\n");
    expect(harness.hashes).toHaveLength(0);
    harness.clock.runDeferred();
    expect(harness.hashes).toEqual([{ seat, hash: harness.hashOf() }]);
  });
});

describe("open and close", () => {
  test("a live screen cannot be replaced; closing drops pending and late damage before a clean reopen", () => {
    harness.feed("hello");
    expect(() => harness.screens.open(seat, CANONICAL)).toThrow();
    expect(harness.frameOf()).toBe("hello\n\n\n\n");
    harness.screens.close(seat);
    expect(harness.feed("late")).toHaveLength(0);
    expect(harness.warnings.map((line) => line.message)).toEqual(["chunk for a seat with no screen"]);
    expect(harness.outputs).toHaveLength(1);
    harness.clock.runDeferred();
    expect(harness.hashes).toHaveLength(0);
    expect(() => harness.screens.close(seat)).not.toThrow();
    harness.screens.open(seat, CANONICAL);
    expect(harness.frameOf()).toBe("\n\n\n\n");
  });
});

describe("observed terminal activity", () => {
  test("cursor-only output counts as activity while empty input and replay do not", () => {
    const openedAt = harness.clock.now();
    harness.clock.advance(ACTIVITY_TEST_STEP_MS);
    harness.feed("");
    expect(harness.outputs).toHaveLength(0);
    expect(harness.frameOf()).toBe("\n\n\n\n");
    expect(harness.screens.activityOf(seat)).toEqual({ openedAt, lastOutputAt: undefined });
    harness.feed("\u001b[H");
    expect(harness.screens.activityOf(seat)).toEqual({
      openedAt,
      lastOutputAt: harness.clock.now(),
    });
    harness.clock.advance(ACTIVITY_TEST_STEP_MS);
    harness.screens.restore(seat, {
      size: CANONICAL,
      steps: [{ kind: "output", bytes: encoder.encode("replayed") }],
    });
    expect(harness.screens.activityOf(seat)).toEqual({
      openedAt: harness.clock.now(),
      lastOutputAt: undefined,
    });
    harness.screens.close(seat);
    expect(harness.screens.activityOf(seat)).toBeUndefined();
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
