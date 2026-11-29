import { describe, expect, test } from "bun:test";
import type { JsonObject } from "./json-value.types.ts";
import { activityOfRow, readListResult, type SeatRow } from "./verb-results-roster.ts";

/*
 * The assessed activity a list row may carry after the legacy fields: protocol 1 reports an assessment that is unknown
 * as `working`, so a client that prefers the assessed state shows it as unknown, and one that does not know the field,
 * or an older daemon that never sends it, reads the row as before.
 */

/** The one row of a reply that carries one. */
function rowOf(seat: JsonObject): SeatRow {
  const [row] = rowsOf(seat);
  if (row === undefined) {
    throw new Error("the reply has no row");
  }
  return row;
}

function rowsOf(...seats: readonly JsonObject[]): readonly SeatRow[] {
  const read = readListResult({ seats });
  if (!read.ok) {
    throw new Error(`list reply refused: ${JSON.stringify(read)}`);
  }
  return read.value.seats;
}

describe("a list row's assessed activity", () => {
  test("is read beside the legacy activity, which stays the word protocol 1 reports", () => {
    const row = rowOf({
      seat: "a",
      pid: 1,
      exited: false,
      activity: "working",
      assessedActivity: "unknown",
    });
    expect(row.activity).toBe("working");
    expect(row.assessedActivity).toBe("unknown");
  });

  test("is absent from a row of an older daemon, which reads exactly as it did", () => {
    const row = rowOf({ seat: "a", pid: 1, exited: false, activity: "idle" });
    expect(row.assessedActivity).toBeUndefined();
    expect(row.activity).toBe("idle");
  });

  test("a state this build cannot name reads as unknown, never as another", () => {
    const row = rowOf({ seat: "a", pid: 1, exited: false, activity: "idle", assessedActivity: "dozing" });
    expect(row.assessedActivity).toBe("unknown");
  });
});

describe("the activity a roster shows for a row", () => {
  test("a seat assessed unknown shows as unknown though protocol 1 lists it as working", () => {
    const row = rowOf({
      seat: "a",
      pid: 1,
      exited: false,
      activity: "working",
      assessedActivity: "unknown",
    });
    expect(activityOfRow(row)).toBe("unknown");
  });

  test("an older daemon's row shows its legacy activity", () => {
    const row = rowOf({ seat: "a", pid: 1, exited: false, activity: "working" });
    expect(activityOfRow(row)).toBe("working");
  });
});
