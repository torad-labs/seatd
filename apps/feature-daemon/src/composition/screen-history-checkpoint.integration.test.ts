// Integration test: a busy screen's scrollback survives a checkpoint, with the bit that says a capture was cut.
// It loads the real libseatd_screen.so through bun:ffi, so build it first with `bun scripts/build-native.ts`.
import { describe, expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import { createScreenService, type ScreenService } from "#features/screen/screen.service.ts";
import { DEFAULT_CAPTURE_LINES, MAX_CAPTURE_LINES } from "#features/screen/screen-capture.policy.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";

const encoder = new TextEncoder();
const CSI = "\u001b[";
const SMALL: GridSize = { cols: 8, rows: 3 };
const WIDE: GridSize = { cols: 200, rows: 3 };
const ROW_NUMBER_DIGITS = 4;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

const live = seatNamed("live");
const rebuilt = seatNamed("rebuilt");

function createScreens(): ScreenService {
  return createScreenService({
    engines: createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined }),
    events: { output: (): void => undefined, hashChanged: (): void => undefined },
    replies: { send: (): void => undefined },
    clock: createManualClock(),
    logger: createMemoryLogger(),
  });
}

/** The text of every capture a client can ask for, and whether the engine says it was cut. */
function capturesOf(
  screens: ScreenService,
  seat: SeatName,
): readonly { readonly lines: number; readonly text: string; readonly isTruncated: boolean }[] {
  return [MAX_CAPTURE_LINES, DEFAULT_CAPTURE_LINES, SMALL.rows].map((lines) => {
    const captured = screens.capture(seat, lines);
    if (!captured.ok) {
      throw new Error("the screen is gone");
    }
    return { lines, text: captured.value.text, isTruncated: captured.value.isTruncated };
  });
}

/** Feeds `script` to a screen, rebuilds it from its checkpoint alone, and returns both screens' captures. */
function capturesRoundTrip(setup: {
  readonly size: GridSize;
  readonly script: string;
  readonly after?: string;
}): {
  readonly live: ReturnType<typeof capturesOf>;
  readonly rebuilt: ReturnType<typeof capturesOf>;
  readonly liveAfter: ReturnType<typeof capturesOf>;
  readonly rebuiltAfter: ReturnType<typeof capturesOf>;
} {
  const screens = createScreens();
  screens.open(live, setup.size);
  screens.feed(live, encoder.encode(setup.script));
  const drawing = screens.checkpoint(live);
  if (drawing === undefined) {
    throw new Error("the busy screen gave no checkpoint");
  }
  screens.restore(rebuilt, { size: drawing.size, steps: [{ kind: "output", bytes: drawing.screen }] });
  const before = { live: capturesOf(screens, live), rebuilt: capturesOf(screens, rebuilt) };
  const after = encoder.encode(setup.after ?? "");
  screens.feed(live, after);
  screens.feed(rebuilt, after);
  const result = {
    ...before,
    liveAfter: capturesOf(screens, live),
    rebuiltAfter: capturesOf(screens, rebuilt),
  };
  screens.close(live);
  screens.close(rebuilt);
  return result;
}

const MANY_ROWS = 10_500;
const LONG_ROWS = 1500;
const LONG_ROW_CHARS = 116;

describe("a busy screen's scrollback survives a checkpoint with its truncation bit", () => {
  test("past the row bound, a rebuilt screen's captures are as truncated as the original's", () => {
    const script = Array.from({ length: MANY_ROWS }, (_row, index) => `row ${index}\r\n`).join("");
    const trips = capturesRoundTrip({ size: SMALL, script, after: "more\r\n" });

    expect(trips.live.find((capture) => capture.lines === MAX_CAPTURE_LINES)?.isTruncated).toBe(true);
    expect(trips.rebuilt).toEqual(trips.live);
    expect(trips.rebuiltAfter).toEqual(trips.liveAfter);
  });

  test("past the byte bound, a rebuilt screen's captures cut the same bytes and say so", () => {
    const script = Array.from(
      { length: LONG_ROWS },
      (_row, index) => `${String(index).padStart(ROW_NUMBER_DIGITS, "0")}${"x".repeat(LONG_ROW_CHARS)}\r\n`,
    ).join("");
    const trips = capturesRoundTrip({ size: WIDE, script, after: "more\r\n" });

    expect(trips.live.find((capture) => capture.lines === MAX_CAPTURE_LINES)?.isTruncated).toBe(true);
    expect(trips.rebuilt).toEqual(trips.live);
    expect(trips.rebuiltAfter).toEqual(trips.liveAfter);
  });

  test("history that fits is kept whole and reads as whole", () => {
    const trips = capturesRoundTrip({ size: SMALL, script: "a\r\nb\r\nc\r\nd\r\ne" });

    expect(trips.live.find((capture) => capture.lines === MAX_CAPTURE_LINES)).toMatchObject({
      text: "a\nb\nc\nd\ne\n",
      isTruncated: false,
    });
    expect(trips.rebuilt).toEqual(trips.live);
  });

  test("the primary screen's history is kept under the alternate screen, and is there when the program leaves it", () => {
    const script = `${Array.from({ length: MANY_ROWS }, (_row, index) => `row ${index}\r\n`).join("")}shell${CSI}?1049hmenu`;
    const trips = capturesRoundTrip({ size: SMALL, script, after: `${CSI}?1049lback` });

    expect(trips.rebuilt).toEqual(trips.live);
    expect(trips.rebuiltAfter).toEqual(trips.liveAfter);
    expect(trips.liveAfter.find((capture) => capture.lines === MAX_CAPTURE_LINES)?.isTruncated).toBe(true);
    expect(trips.liveAfter.find((capture) => capture.lines === MAX_CAPTURE_LINES)?.text).toContain(
      "shellback",
    );
  });
});
