import { beforeEach, describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { CANONICAL, createHarness, decoder, type Harness, SYNC_DEADLINE_MS } from "./_screen-harness.ts";

/** How long the waiting tests let a caller wait, in ms. */
const WAIT_TIMEOUT_MS = 100;
const seat = seatNamed("builder-a");
let harness: Harness;

beforeEach(() => {
  harness = createHarness(seat);
  harness.screens.open(seat, CANONICAL);
});

/** Concurrent waiters share a frame, not a deadline. */
function immediateAndNextFrameTests(): void {
  test("only current hashes wait; a redraw leaves later waiters parked after one times out", async () => {
    const stale = harness.hashOf();
    harness.feed("hello");
    harness.clock.runDeferred();
    const hash = harness.hashOf();
    expect(hash).not.toBe(stale);
    const ask = (sinceHash: number | undefined): ReturnType<typeof harness.screens.waitForChange> =>
      harness.screens.waitForChange(seat, { sinceHash, timeoutMs: WAIT_TIMEOUT_MS });
    const pending = ask(hash);
    expect(await ask(undefined)).toEqual({ ok: true, value: hash });
    expect(await ask(stale)).toEqual({ ok: true, value: hash });
    expect(harness.clock.pendingTimers).toBe(1);
    const earlier = harness.screens.waitForChange(seat, { sinceHash: hash, timeoutMs: 1 });
    harness.feed("\u001b[1;1Hhello");
    harness.clock.runDeferred();
    harness.clock.advance(1);
    expect(await earlier).toEqual({ ok: false, error: { kind: "timedOut", hash } });
    expect(harness.clock.pendingTimers).toBe(1);
    harness.feed("\r\nmore");
    harness.clock.runDeferred();
    expect(harness.hashOf()).not.toBe(hash);
    expect(await pending).toEqual({ ok: true, value: harness.hashOf() });
    expect(harness.clock.pendingTimers).toBe(0);
  });
}

function closeTests(): void {
  test("closing a screen rejects all waiters and cancels its pending update", async () => {
    harness.feed("hello");
    harness.clock.runDeferred();
    harness.feed("\u001b[?2026h");
    expect(harness.clock.pendingTimers).toBe(1);
    const options = { sinceHash: harness.hashOf(), timeoutMs: WAIT_TIMEOUT_MS };
    const first = harness.screens.waitForChange(seat, options);
    const second = harness.screens.waitForChange(seat, options);
    harness.screens.close(seat);
    const closed = { ok: false, error: { kind: "noScreen", seat } } as const;
    expect(await first).toEqual(closed);
    expect(await second).toEqual(closed);
    expect(await harness.screens.waitForChange(seat, { ...options, sinceHash: undefined })).toEqual(closed);
    expect(harness.clock.pendingTimers).toBe(0);
  });
}

describe("waitForChange", () => {
  immediateAndNextFrameTests();
  closeTests();
});

describe("a buffered synchronized update", () => {
  test("the frame stays stale until the deadline, then the flush publishes it", () => {
    harness.feed("before");
    harness.clock.runDeferred();
    harness.feed("\u001b[?2026h");
    const fromFeed = harness.feed("\rheld  \u001b[6n");
    expect(fromFeed.length).toBe(0);
    expect(harness.sentReplies).toHaveLength(0);
    expect(harness.frameOf()).toBe("before\n\n\n\n");
    harness.clock.advance(SYNC_DEADLINE_MS);
    expect(harness.frameOf()).toBe("held\n\n\n\n");
    harness.clock.runDeferred();
    expect(harness.hashes.length).toBeGreaterThan(1);
    expect(harness.sentReplies).toHaveLength(1);
    expect(decoder.decode(harness.sentReplies[0]?.bytes ?? new Uint8Array(0))).toBe("\u001b[1;7R");
  });

  test("the opening query replies immediately and an explicit end leaves no revision for the deadline", () => {
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => {
      revisions.push(revision);
    });
    expect(decoder.decode(harness.feed("ab\u001b[?2026h\u001b[6n"))).toBe("\u001b[1;3R");
    expect(harness.frameOf()).toBe("ab\n\n\n\n");
    expect(harness.screens.checkpoint(seat)).toBeUndefined();
    harness.clock.runDeferred();
    harness.feed("\rshown\u001b[?2026l");
    expect(harness.frameOf()).toBe("shown\n\n\n\n");
    harness.clock.runDeferred();
    expect(revisions).toEqual([1, 2]);
    harness.clock.advance(SYNC_DEADLINE_MS);
    harness.clock.runDeferred();
    expect(revisions).toEqual([1, 2]);
    expect(harness.clock.pendingTimers).toBe(0);
  });
});
