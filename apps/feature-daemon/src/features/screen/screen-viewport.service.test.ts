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
  test("cursor and mode changes each move the revision but not the content hash", () => {
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => {
      revisions.push(revision);
    });
    harness.feed("\u001b[3;5H");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
    expect(harness.hashes).toHaveLength(0);
    harness.feed("\u001b[?25l");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1, 2]);
    expect(harness.hashes).toHaveLength(0);
  });
}

/** Watcher lifetimes and synchronized updates. */
function revisionWatcherTests(): void {
  test("writes coalesce and unwatch detaches only its listener, not the seat's other watcher", () => {
    const revisions: number[] = [];
    const staying: number[] = [];
    const unwatch = harness.screens.watchRevision(seat, (revision) => revisions.push(revision));
    harness.screens.watchRevision(seat, (revision) => staying.push(revision));
    harness.feed("a");
    harness.feed("\u001b[3;5H");
    harness.feed("b");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
    unwatch();
    harness.feed("c");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1]);
    expect(staying).toEqual([1, 2]);
    harness.feed("d");
    harness.screens.close(seat);
    harness.clock.runDeferred();
    expect(staying).toEqual([1, 2]);
  });

  test("a watcher without a screen sees neither other seats nor a later opening", () => {
    const missing = seatNamed("builder-b");
    const revisions: number[] = [];
    const unwatch = harness.screens.watchRevision(missing, (revision) => revisions.push(revision));
    harness.feed("a");
    harness.clock.runDeferred();
    harness.screens.open(missing, CANONICAL);
    harness.screens.feed(missing, encoder.encode("b"));
    harness.clock.runDeferred();
    expect(revisions).toEqual([]);
    unwatch();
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
  test("a small viewport pans with the cursor and crops the same canonical grid at either origin", () => {
    harness.feed("abcdefghij\r\nklmnopqrst\r\nuvwxyz0123");
    const size = { cols: 4, rows: 2 };
    const paint = harness.screens.paint(seat, size);
    // The cursor sits at column 10 of row 2, so the crop shows columns 7 to 10 of rows 1 and 2.
    expect(paint.ok && paint.value.bytes).toContain("rst");
    expect(paint.ok && paint.value.bytes).toContain("123");
    expect(paint.ok && paint.value.bytes).not.toContain("uvwx");
    expect(paint.ok && paint.value.viewportInput).toMatchObject({ col: 7, row: 1 });

    harness.feed("\u001b[1;1H");
    const origin = harness.screens.paint(seat, size);
    expect(origin.ok && origin.value.bytes).toContain(
      "\u001b[1;1H\u001b[0m\u001b[39m\u001b[49mabcd\u001b[0m\u001b[2;1H\u001b[0m\u001b[39m\u001b[49mklmn\u001b[0m",
    );
    expect(origin.ok && origin.value.bytes.endsWith("\u001b[1;1H\u001b[?25h")).toBe(true);
    expect(origin.ok && origin.value.viewportInput).toEqual({ col: 0, row: 0, mouseEncoding: "legacy" });
  });

  test("a wide glyph paints whole through the memory engine's cells", () => {
    harness.feed("a界b");
    const paint = harness.screens.paint(seat, { cols: 5, rows: 1 });
    expect(paint.ok && paint.value.bytes).toContain("a界b");
  });
});
