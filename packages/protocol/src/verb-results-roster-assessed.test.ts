import { expect, test } from "bun:test";
import { activityOfRow, readListResult } from "./verb-results-roster.ts";

test("each row prefers its own assessment, even unknown, and falls back only if absent", () => {
  const read = readListResult({
    seats: [
      { seat: "future", pid: 1, activity: "idle", assessedActivity: "dozing" },
      { seat: "assessed", pid: 2, activity: "working", assessedActivity: "unknown" },
      { seat: "legacy", pid: 3, activity: "working" },
    ],
  });
  if (!read.ok) {
    throw new Error(read.error.reason);
  }
  const { seats } = read.value;
  expect(seats.map((row) => row.activity)).toEqual(["idle", "working", "working"]);
  expect(seats.map((row) => row.assessedActivity)).toEqual(["unknown", "unknown", undefined]);
  expect(seats.map((row) => activityOfRow(row))).toEqual(["unknown", "unknown", "working"]);
});
