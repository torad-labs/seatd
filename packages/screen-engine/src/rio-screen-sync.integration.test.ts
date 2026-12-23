// Integration test: the synchronized updates of the real native library. Build it first with build-native.
// A synchronized update (DECSET 2026) holds its bytes back until it ends or 150 ms pass. rio-vt checks
// that deadline only when fed, so a writer that begins one and goes quiet is flushed only by tick().
// rio-vt still parses the rest of the chunk that carries the begin sequence and holds back only later
// chunks, so these tests feed the begin sequence on its own.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { decoder, encoder, fnv1a, sgr, TEST_TIMEOUT_MS } from "./_screen-test-support.ts";
import { RioScreen } from "./rio-screen.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const BEGIN_SYNC = "\x1b[?2026h";
const END_SYNC = "\x1b[?2026l";
const SYNC_TIMEOUT_MS = 150;
const DEADLINE_WAIT_BOUND_MS = 2000;
const NOTHING_FLUSHED = { isFlushed: false, isDamaged: false } as const;
const TEXT_FLUSHED = { isFlushed: true, isDamaged: true } as const;
const STYLED = `${sgr("53")}A${sgr("55")}B`;

const STYLED_CELLS = [
  { text: "A", style: { isOverline: true } },
  { text: "B", style: { isOverline: false, isDefault: true } },
];

// Waits on the engine's own answer, sleeping only the milliseconds it says are left.
const waitForSyncDeadline = async (screen: RioScreen): Promise<void> => {
  const givenUpAt = performance.now() + DEADLINE_WAIT_BOUND_MS;
  let left = screen.syncDeadlineMs();
  while (left !== undefined && left > 0) {
    if (performance.now() > givenUpAt) {
      throw new Error(`the sync deadline never came, ${left} ms left`);
    }
    await Bun.sleep(left);
    left = screen.syncDeadlineMs();
  }
};

describe("the screen engine's synchronized update deadline", () => {
  test("holds an unended update until its deadline, then tick shows its text and answers its query", async () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.feed(encoder.encode("plain\r"));
    expect(screen.syncDeadlineMs()).toBeUndefined();
    expect(screen.tick()).toEqual(NOTHING_FLUSHED);
    screen.feed(encoder.encode(BEGIN_SYNC));
    const before = screen.frame();
    expect(before.split("\n")[0]).toBe("plain");
    const hashBefore = screen.hash();
    expect(screen.feed(encoder.encode(`${STYLED}cdef\x1b[6n`))).toBe(false);
    expect(screen.frame()).toBe(before);
    expect(screen.hash()).toBe(hashBefore);
    expect(screen.takeReplies().length).toBe(0);
    const left = screen.syncDeadlineMs();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(SYNC_TIMEOUT_MS);
    expect(screen.tick()).toEqual(NOTHING_FLUSHED);
    expect(screen.frame()).toBe(before);

    await waitForSyncDeadline(screen);
    expect(screen.syncDeadlineMs()).toBe(0);
    expect(screen.tick()).toEqual(TEXT_FLUSHED);
    expect(screen.frame().split("\n")[0]).toBe("ABcdef");
    expect(screen.cells()[0]?.slice(0, STYLED_CELLS.length)).toMatchObject(STYLED_CELLS);
    expect(screen.hash()).toBe(fnv1a(screen.frame()));
    expect(screen.hash()).not.toBe(hashBefore);
    expect(decoder.decode(screen.takeReplies())).toBe("\x1b[1;7R");
    expect(screen.syncDeadlineMs()).toBeUndefined();
    expect(screen.tick()).toEqual(NOTHING_FLUSHED);

    expect(screen.feed(encoder.encode(" text"))).toBe(true);
    expect(screen.frame().split("\n")[0]).toBe("ABcdef text");
  });
});

describe("the screen engine's flush of a synchronized update", () => {
  test("an empty update after a mode-only flush does not flush again or damage the screen", async () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.feed(encoder.encode(`hello${BEGIN_SYNC}`));
    screen.feed(encoder.encode("\x1b[?25l"));
    expect(screen.mode().isCursorVisible).toBe(true);
    await waitForSyncDeadline(screen);
    expect(screen.tick()).toEqual({ isFlushed: true, isDamaged: false });
    expect(screen.mode().isCursorVisible).toBe(false);
    const before = screen.frame();
    screen.feed(encoder.encode(BEGIN_SYNC));
    expect(screen.feed(new Uint8Array())).toBe(false);
    await waitForSyncDeadline(screen);
    expect(screen.tick()).toEqual(NOTHING_FLUSHED);
    expect(screen.syncDeadlineMs()).toBeUndefined();
    expect(screen.frame()).toBe(before);
    expect(screen.mode().isCursorVisible).toBe(false);
  });
});

describe("the screen engine's end of a synchronized update", () => {
  test("back-to-back split and single-chunk updates flush their own styled cells and clear the deadline", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.feed(encoder.encode(BEGIN_SYNC));
    expect(screen.feed(encoder.encode(`${STYLED}cde\x1b[6n`))).toBe(false);
    expect(screen.takeReplies().length).toBe(0);
    expect(screen.syncDeadlineMs()).toBeDefined();
    expect(screen.feed(encoder.encode(`!${END_SYNC}`))).toBe(true);
    expect(screen.frame().split("\n")[0]).toBe("ABcde!");
    expect(screen.cells()[0]?.slice(0, STYLED_CELLS.length)).toMatchObject(STYLED_CELLS);
    expect(decoder.decode(screen.takeReplies())).toBe("\x1b[1;6R");
    expect(screen.syncDeadlineMs()).toBeUndefined();
    expect(screen.tick()).toEqual(NOTHING_FLUSHED);
    screen.feed(encoder.encode(`\r\n${BEGIN_SYNC}${STYLED}${END_SYNC}`));
    expect(screen.cells()[1]?.slice(0, STYLED_CELLS.length)).toMatchObject(STYLED_CELLS);
    expect(screen.syncDeadlineMs()).toBeUndefined();
    expect(screen.tick()).toEqual(NOTHING_FLUSHED);
  });
});
