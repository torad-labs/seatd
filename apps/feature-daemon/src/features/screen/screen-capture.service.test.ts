import { beforeEach, describe, expect, test } from "bun:test";
import { CANONICAL, createHarness, type Harness, seatNamed } from "./_screen-harness.ts";

const TWO_ROWS = 2;
const ONE_HOUR_MS = 3_600_000;
const seat = seatNamed("builder-a");
let harness: Harness;

beforeEach(() => {
  harness = createHarness(seat);
  harness.screens.open(seat, CANONICAL);
});

function capturedText(lines?: number): string | undefined {
  const captured = harness.screens.capture(seat, lines);
  if (!captured.ok) {
    return undefined;
  }
  return captured.value.text;
}

describe("a screen frozen as its process ends", () => {
  test("capture reads what the process printed, and the live screen's other reads end", () => {
    harness.feed("usage: probe NAME\r\nno such name\r\n");
    const live = capturedText();
    harness.screens.freeze(seat);
    expect(capturedText()).toBe(live);
    expect(capturedText()).toContain("usage: probe NAME\nno such name\n");
    expect(harness.screens.readFrame(seat).ok).toBe(false);
    expect(harness.screens.readCells(seat).ok).toBe(false);
    expect(harness.screens.sizeOf(seat)).toBeUndefined();
  });

  test("capture of fewer rows takes the newest, as the live screen does", () => {
    harness.feed("one\r\ntwo\r\nthree");
    const live = harness.screens.capture(seat, TWO_ROWS);
    harness.screens.freeze(seat);
    expect(harness.screens.capture(seat, TWO_ROWS)).toEqual(live);
  });

  test("the text is kept until the screen is closed", () => {
    harness.feed("printed");
    harness.screens.freeze(seat);
    harness.clock.advance(ONE_HOUR_MS);
    expect(capturedText()).toContain("printed");
    harness.screens.close(seat);
    expect(harness.screens.capture(seat).ok).toBe(false);
  });

  test("a seat that printed nothing keeps blank rows, not a refusal", () => {
    harness.screens.freeze(seat);
    expect(capturedText()?.trim()).toBe("");
  });

  test("a screen opened again for the name starts blank and forgets the old text", () => {
    harness.feed("first run");
    harness.screens.freeze(seat);
    harness.screens.open(seat, CANONICAL);
    expect(capturedText()).not.toContain("first run");
  });

  test("freezing a seat with no screen keeps nothing", () => {
    harness.screens.freeze(seatNamed("nobody"));
    expect(harness.screens.capture(seatNamed("nobody")).ok).toBe(false);
  });

  test("a screen that lost output stays marked as incomplete in what it kept", () => {
    harness.feed("partial");
    harness.screens.markTruncated(seat);
    harness.screens.freeze(seat);
    const captured = harness.screens.capture(seat);
    expect(captured.ok && captured.value.isTruncated).toBe(true);
  });
});
