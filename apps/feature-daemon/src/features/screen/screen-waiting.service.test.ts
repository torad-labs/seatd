import { beforeEach, describe, expect, test } from "bun:test";
import {
  CANONICAL,
  createHarness,
  decoder,
  type Harness,
  SYNC_DEADLINE_MS,
  seatNamed,
} from "./_screen-harness.ts";

/** How long the waiting tests let a caller wait, in ms. */
const WAIT_TIMEOUT_MS = 100;
const seat = seatNamed("builder-a");
let harness: Harness;

beforeEach(() => {
  harness = createHarness(seat);
  harness.screens.open(seat, CANONICAL);
});

/** A caller answered at once, and one that parks until the next frame. */
function immediateAndNextFrameTests(): void {
  test("a caller with no hash is answered at once with the current one", async () => {
    harness.feed("hello");
    const waited = await harness.screens.waitForChange(seat, {
      sinceHash: undefined,
      timeoutMs: WAIT_TIMEOUT_MS,
    });
    expect(waited.ok && waited.value).toBe(harness.hashOf());
  });

  test("a caller holding a stale hash is answered at once", async () => {
    harness.feed("hello");
    const waited = await harness.screens.waitForChange(seat, { sinceHash: 1, timeoutMs: WAIT_TIMEOUT_MS });
    expect(waited.ok).toBe(true);
  });

  test("a caller holding the current hash waits for the next frame", async () => {
    harness.feed("hello");
    harness.clock.runDeferred();
    const hash = harness.hashes[0]?.hash ?? 0;
    const pending = harness.screens.waitForChange(seat, { sinceHash: hash, timeoutMs: WAIT_TIMEOUT_MS });
    harness.feed("\r\nmore");
    harness.clock.runDeferred();
    const waited = await pending;
    expect(waited.ok).toBe(true);
    expect(waited.ok && waited.value).not.toBe(hash);
    expect(harness.clock.pendingTimers).toBe(0);
  });
}

/** A caller that is still parked when its deadline passes, when its screen closes, and one with no screen. */
function deadlineAndCloseTests(): void {
  test("a frame that does not change leaves the caller waiting until the deadline", async () => {
    harness.feed("hello");
    harness.clock.runDeferred();
    const hash = harness.hashes[0]?.hash ?? 0;
    const pending = harness.screens.waitForChange(seat, { sinceHash: hash, timeoutMs: WAIT_TIMEOUT_MS });
    harness.feed("\u001b[1;1Hhello");
    harness.clock.runDeferred();
    harness.clock.advance(WAIT_TIMEOUT_MS);
    const waited = await pending;
    expect(waited.ok).toBe(false);
    expect(!waited.ok && waited.error).toEqual({ kind: "timedOut", hash });
  });

  test("closing the screen fails every waiter", async () => {
    harness.feed("hello");
    harness.clock.runDeferred();
    const pending = harness.screens.waitForChange(seat, {
      sinceHash: harness.hashes[0]?.hash ?? 0,
      timeoutMs: WAIT_TIMEOUT_MS,
    });
    harness.screens.close(seat);
    const waited = await pending;
    expect(!waited.ok && waited.error).toEqual({ kind: "noScreen", seat });
    expect(harness.clock.pendingTimers).toBe(0);
  });

  test("an unknown seat fails at once", async () => {
    const waited = await harness.screens.waitForChange(seatNamed("nobody"), {
      sinceHash: undefined,
      timeoutMs: WAIT_TIMEOUT_MS,
    });
    expect(waited.ok).toBe(false);
  });
}

describe("waitForChange", () => {
  immediateAndNextFrameTests();
  deadlineAndCloseTests();
});

describe("a buffered synchronized update", () => {
  test("the frame stays stale until the deadline, then the flush publishes it", () => {
    harness.feed("before");
    harness.clock.runDeferred();
    harness.feed("\u001b[?2026h");
    harness.feed("\rheld  ");
    expect(harness.frameOf()).toBe("before\n\n\n\n");
    harness.clock.advance(SYNC_DEADLINE_MS);
    expect(harness.frameOf()).toBe("held\n\n\n\n");
    harness.clock.runDeferred();
    expect(harness.hashes.length).toBeGreaterThan(1);
  });

  test("a query held through the update is answered by the flush, through SeatReplies", () => {
    harness.feed("\u001b[?2026h");
    const fromFeed = harness.feed("held\u001b[6n");
    expect(fromFeed.length).toBe(0);
    harness.clock.advance(SYNC_DEADLINE_MS);
    expect(harness.sentReplies).toHaveLength(1);
    expect(decoder.decode(harness.sentReplies[0]?.bytes ?? new Uint8Array(0))).toBe("\u001b[1;5R");
  });

  test("an update a later chunk ended moves no revision when its deadline passes", () => {
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => {
      revisions.push(revision);
    });
    harness.feed("\u001b[?2026h");
    harness.clock.runDeferred();
    harness.feed("shown\u001b[?2026l");
    expect(harness.frameOf()).toBe("shown\n\n\n\n");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1, 2]);
    harness.clock.advance(SYNC_DEADLINE_MS);
    harness.clock.runDeferred();
    expect(revisions).toEqual([1, 2]);
    expect(harness.clock.pendingTimers).toBe(0);
  });

  test("a query in the chunk that opens the update is answered from feed, not held", () => {
    expect(decoder.decode(harness.feed("ab\u001b[?2026h\u001b[6n"))).toBe("\u001b[1;3R");
    expect(harness.frameOf()).toBe("ab\n\n\n\n");
  });

  test("closing the screen clears the timer", () => {
    harness.feed("\u001b[?2026h");
    expect(harness.clock.pendingTimers).toBe(1);
    harness.screens.close(seat);
    expect(harness.clock.pendingTimers).toBe(0);
  });
});
