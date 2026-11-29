import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { type ActivityChange, createActivityRecorder } from "./activity-recorder.service.ts";

/*
 * The record each seat's readings build: a change only where the state differs from the last one kept, late
 * readings dropped, a bound on the changes kept with the oldest dropped first, and a window over them.
 */

const MAX_ENTRIES = 3;
/** The times the readings are made at, in milliseconds, and the window starts the test asks for. */
const AT = { third: 3000, betweenSecondAndThird: 2500, afterAll: 9000, beforeAll: 500 } as const;

function seatNamed(raw: string): SeatName {
  const seat = parseSeatName(raw);
  if (!seat.ok) {
    throw new Error(`${raw} is not a seat name`);
  }
  return seat.value;
}

const FLIP = seatNamed("flip");

/** A recorder over the readings given, each noted for the flip seat in turn. */
function recorded(readings: readonly ActivityChange[]): ReturnType<typeof createActivityRecorder> {
  const recorder = createActivityRecorder({ maxEntries: MAX_ENTRIES });
  for (const reading of readings) {
    recorder.noted(FLIP, reading);
  }
  return recorder;
}

describe("a seat's activity record", () => {
  test("begins at its first reading, and a reading in the state it last holds is no change", () => {
    const recorder = recorded([
      { state: "working", at: 1000 },
      { state: "working", at: 2000 },
      { state: "idle", at: 3000 },
    ]);
    expect(recorder.recordOf(FLIP, undefined)).toEqual({
      since: 1000,
      held: undefined,
      changes: [
        { state: "working", at: 1000 },
        { state: "idle", at: 3000 },
      ],
    });
    expect(recorder.lastReadAt(FLIP)).toBe(AT.third);
  });

  test("drops a reading made before the last one it took, which arrived late", () => {
    const recorder = recorded([
      { state: "idle", at: 3000 },
      { state: "working", at: 2500 },
    ]);
    expect(recorder.recordOf(FLIP, undefined)?.changes).toEqual([{ state: "idle", at: 3000 }]);
    expect(recorder.lastReadAt(FLIP)).toBe(AT.third);
  });

  test("keeps at most its bound of changes, dropping the oldest first, and still begins when it began", () => {
    const recorder = recorded([
      { state: "working", at: 1000 },
      { state: "idle", at: 2000 },
      { state: "waiting", at: 3000 },
      { state: "working", at: 4000 },
      { state: "dead", at: 5000 },
    ]);
    expect(recorder.recordOf(FLIP, undefined)).toEqual({
      since: 1000,
      held: undefined,
      changes: [
        { state: "waiting", at: 3000 },
        { state: "working", at: 4000 },
        { state: "dead", at: 5000 },
      ],
    });
  });

  test("over a window, answers the changes from its start on and holds the one in force when it began", () => {
    const recorder = recorded([
      { state: "working", at: 1000 },
      { state: "idle", at: 2000 },
      { state: "working", at: 3000 },
    ]);
    expect(recorder.recordOf(FLIP, AT.betweenSecondAndThird)).toEqual({
      since: 1000,
      held: { state: "idle", at: 2000 },
      changes: [{ state: "working", at: 3000 }],
    });
    expect(recorder.recordOf(FLIP, AT.afterAll)).toEqual({
      since: 1000,
      held: { state: "working", at: 3000 },
      changes: [],
    });
    expect(recorder.recordOf(FLIP, AT.beforeAll)?.held).toBeUndefined();
  });

  test("is forgotten once the daemon no longer lists its seat, and a seat with none answers none", () => {
    const recorder = recorded([{ state: "working", at: 1000 }]);
    const kept = seatNamed("kept");
    recorder.noted(kept, { state: "idle", at: 1000 });
    recorder.keepOnly(new Set([kept]));
    expect(recorder.recordOf(FLIP, undefined)).toBeUndefined();
    expect(recorder.lastReadAt(FLIP)).toBeUndefined();
    expect(recorder.recordOf(kept, undefined)?.changes).toEqual([{ state: "idle", at: 1000 }]);
  });
});
