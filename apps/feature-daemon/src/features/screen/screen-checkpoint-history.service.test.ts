import { describe, expect, test } from "bun:test";
import { createHarness, seatNamed } from "./_screen-harness.ts";
import type { ScreenCapture } from "./screen.types.ts";
import { MAX_CAPTURE_LINES } from "./screen-capture.policy.ts";

/*
 * A checkpoint carries the screen's own bounded history, not a capture clipped at the public bounds, so a screen
 * rebuilt from it reads as truncated exactly when the original does.
 */

const seat = seatNamed("builder-a");
const rebuilt = seatNamed("builder-b");
const MANY_ROWS = 10_500;
const LONG_ROWS = 1500;
const LONG_ROW_CHARS = 116;

interface Captures {
  readonly live: ScreenCapture;
  readonly rebuilt: ScreenCapture;
}

function roundTrip(setup: {
  readonly size: { cols: number; rows: number };
  readonly script: string;
}): Captures {
  const harness = createHarness(seat);
  harness.screens.open(seat, setup.size);
  harness.feed(setup.script);
  const drawing = harness.screens.checkpoint(seat);
  if (drawing === undefined) {
    throw new Error("the busy screen gave no checkpoint");
  }
  harness.screens.restore(rebuilt, {
    size: drawing.size,
    steps: [{ kind: "output", bytes: drawing.screen }],
  });
  const original = harness.screens.capture(seat, MAX_CAPTURE_LINES);
  const copy = harness.screens.capture(rebuilt, MAX_CAPTURE_LINES);
  if (!(original.ok && copy.ok)) {
    throw new Error("the screen is gone");
  }
  return { live: original.value, rebuilt: copy.value };
}

describe("scrollback past the capture bounds", () => {
  test("more rows than a capture returns leave the rebuilt screen's capture truncated, as the original's is", () => {
    const script = Array.from({ length: MANY_ROWS }, (_row, index) => `row ${index}\r\n`).join("");

    const trips = roundTrip({ size: { cols: 8, rows: 3 }, script });

    expect(trips.live.isTruncated).toBe(true);
    expect(trips.rebuilt).toEqual(trips.live);
  });

  test("more bytes than a capture returns leave the rebuilt screen's capture truncated, as the original's is", () => {
    const script = Array.from(
      { length: LONG_ROWS },
      (_row, index) => `${index} ${"x".repeat(LONG_ROW_CHARS)}\r\n`,
    ).join("");

    const trips = roundTrip({ size: { cols: 200, rows: 3 }, script });

    expect(trips.live.isTruncated).toBe(true);
    expect(trips.rebuilt).toEqual(trips.live);
  });

  test("scrollback inside both bounds is kept whole", () => {
    const trips = roundTrip({ size: { cols: 8, rows: 2 }, script: "a\r\nb\r\nc\r\nd" });

    expect(trips.live).toEqual({ text: "a\nb\nc\nd\n", isTruncated: false });
    expect(trips.rebuilt).toEqual(trips.live);
  });
});
