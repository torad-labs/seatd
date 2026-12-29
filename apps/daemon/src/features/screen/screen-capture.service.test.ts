import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_CAPTURE_LINES } from "@seatd/protocol/verb-capture";
import { seatNamed } from "#kernel/_seat-names.ts";
import { CANONICAL, createHarness, type Harness } from "./_screen-harness.ts";

const TWO_ROWS = 2;
const ONE_HOUR_MS = 3_600_000;
const seat = seatNamed("builder-a");
let harness: Harness;

beforeEach(() => {
  harness = createHarness(seat);
  harness.screens.open(seat, CANONICAL);
});

function capturedText(): string | undefined {
  const captured = harness.screens.capture(seat, DEFAULT_CAPTURE_LINES);
  if (!captured.ok) {
    return undefined;
  }
  return captured.value.text;
}

describe("a screen frozen as its process ends", () => {
  test("the last live capture, but no interactive screen, persists until closed", () => {
    harness.feed("usage: probe NAME\r\nno such name\r\n");
    const newest = harness.screens.capture(seat, TWO_ROWS);
    const live = capturedText();
    harness.screens.freeze(seat);
    expect(harness.screens.capture(seat, TWO_ROWS)).toEqual(newest);
    expect(capturedText()).toBe(live);
    expect(capturedText()).toContain("usage: probe NAME\nno such name\n");
    expect(harness.screens.readFrame(seat).ok).toBe(false);
    expect(harness.screens.readCells(seat).ok).toBe(false);
    expect(harness.screens.sizeOf(seat)).toBeUndefined();
    harness.clock.advance(ONE_HOUR_MS);
    expect(capturedText()).toBe(live);
    // Its process's end, told again, forgets nothing of what the first telling kept.
    harness.screens.freeze(seat);
    expect(capturedText()).toBe(live);
    harness.screens.close(seat);
    expect(harness.screens.capture(seat, DEFAULT_CAPTURE_LINES).ok).toBe(false);
  });

  test("a fresh blank seat does not inherit text or truncation from the frozen run it replaces", () => {
    harness.feed("one\r\ntwo\r\nthree");
    const live = harness.screens.capture(seat, TWO_ROWS);
    harness.screens.markTruncated(seat);
    harness.screens.freeze(seat);
    if (!live.ok) {
      throw new Error("missing capture");
    }
    expect(harness.screens.capture(seat, TWO_ROWS)).toEqual({
      ok: true,
      value: { ...live.value, isTruncated: true },
    });
    expect(harness.screens.capture(seat, DEFAULT_CAPTURE_LINES)).toMatchObject({
      ok: true,
      value: { isTruncated: true },
    });
    harness.screens.open(seat, CANONICAL);
    expect(capturedText()?.trim()).toBe("");
    harness.screens.freeze(seat);
    expect(capturedText()?.trim()).toBe("");
    expect(harness.screens.capture(seat, DEFAULT_CAPTURE_LINES)).toMatchObject({
      ok: true,
      value: { isTruncated: false },
    });
  });
});
