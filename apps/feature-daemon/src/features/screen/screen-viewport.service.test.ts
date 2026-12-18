import { beforeEach, describe, expect, test } from "bun:test";
import {
  CANONICAL,
  createHarness,
  encoder,
  type Harness,
  SYNC_DEADLINE_MS,
  seatNamed,
} from "./_screen-harness.ts";

const seat = seatNamed("builder-a");
let harness: Harness;

beforeEach(() => {
  harness = createHarness(seat);
  harness.screens.open(seat, CANONICAL);
});

/** What a write or a flush does to the revision a watcher sees. */
function revisionTurnTests(): void {
  test("a cursor-only move notifies the revision while the hash stands still", () => {
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => {
      revisions.push(revision);
    });
    harness.feed("\u001b[3;5H");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
    expect(harness.hashes).toHaveLength(0);
  });

  test("a mode flip notifies the revision while the hash stands still", () => {
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => {
      revisions.push(revision);
    });
    harness.feed("\u001b[?25l");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
    expect(harness.hashes).toHaveLength(0);
  });

  test("many writes in one turn notify once", () => {
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => {
      revisions.push(revision);
    });
    harness.feed("a");
    harness.feed("\u001b[3;5H");
    harness.feed("b");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
  });
}

/** Who is told, and who is not: unwatching, a seat with no screen, a closed seat, a flushed update. */
function revisionWatcherTests(): void {
  test("unwatch stops notifications", () => {
    const revisions: number[] = [];
    const unwatch = harness.screens.watchRevision(seat, (revision) => {
      revisions.push(revision);
    });
    harness.feed("a");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
    unwatch();
    harness.feed("b");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
  });

  test("watching a seat with no screen watches nothing, not even once that seat gets a screen", () => {
    const missing = seatNamed("builder-b");
    let calls = 0;
    const unwatch = harness.screens.watchRevision(missing, () => {
      calls += 1;
    });
    harness.screens.open(missing, CANONICAL);
    harness.screens.feed(missing, encoder.encode("a"));
    harness.clock.runDeferred();
    expect(calls).toBe(0);
    unwatch();
  });

  test("closing the seat drops its watchers", () => {
    let calls = 0;
    harness.screens.watchRevision(seat, () => {
      calls += 1;
    });
    harness.feed("a");
    harness.screens.close(seat);
    harness.clock.runDeferred();
    expect(calls).toBe(0);
  });

  test("a synchronized-update flush moves the revision even when the hash stands still", () => {
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => {
      revisions.push(revision);
    });
    harness.feed("\u001b[?2026h");
    harness.feed("\u001b[3;5H");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
    expect(harness.hashes).toHaveLength(0);
    harness.clock.advance(SYNC_DEADLINE_MS);
    harness.clock.runDeferred();
    expect(revisions).toEqual([1, 2]);
    expect(harness.hashes).toHaveLength(0);
  });
}

describe("watchRevision", () => {
  revisionTurnTests();
  revisionWatcherTests();
});

describe("paint", () => {
  test("a paint crops the canonical screen to the client's viewport", () => {
    harness.feed("abcdefghij\r\nklmnopqrst\r\nuvwxyz\u001b[1;1H");
    const paint = harness.screens.paint(seat, { cols: 4, rows: 2 });
    expect(paint.ok && paint.value.bytes).toContain(
      "\u001b[1;1H\u001b[0m\u001b[39m\u001b[49mabcd\u001b[0m\u001b[2;1H\u001b[0m\u001b[39m\u001b[49mklmn\u001b[0m",
    );
    expect(paint.ok && paint.value.bytes.endsWith("\u001b[1;1H\u001b[?25h")).toBe(true);
    expect(paint.ok && paint.value.viewportInput).toEqual({ col: 0, row: 0, mouseEncoding: "legacy" });
  });

  test("a paint pans to keep the cursor in a viewport too small for the grid", () => {
    harness.feed("abcdefghij\r\nklmnopqrst\r\nuvwxyz0123");
    const paint = harness.screens.paint(seat, { cols: 4, rows: 2 });
    // The cursor sits at column 10 of row 2, so the crop shows columns 7 to 10 of rows 1 and 2.
    expect(paint.ok && paint.value.bytes).toContain("rst");
    expect(paint.ok && paint.value.bytes).toContain("123");
    expect(paint.ok && paint.value.bytes).not.toContain("uvwx");
  });

  test("a wide glyph paints whole through the memory engine's cells", () => {
    harness.feed("a界b");
    const paint = harness.screens.paint(seat, { cols: 5, rows: 1 });
    expect(paint.ok && paint.value.bytes).toContain("a界b");
  });

  test("an unknown seat is a failure", () => {
    expect(harness.screens.paint(seatNamed("nobody"), { cols: 4, rows: 2 }).ok).toBe(false);
  });
});
