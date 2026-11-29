import { describe, expect, test } from "bun:test";
import { load } from "./_daemon-config-rig.ts";

/** How many changes of activity the daemon keeps per seat (09-wire-protocol.md, activityHistory). */

const DEFAULT_ENTRIES = 1440;
const FEWER = 120;

describe("daemon config, the activity record's bound", () => {
  test("keeps 1440 changes per seat unless SEATD_ACTIVITY_HISTORY_ENTRIES raises or lowers it", () => {
    expect(load().activityHistoryEntries).toBe(DEFAULT_ENTRIES);
    expect(
      load(["HOME", "/home/tester"], ["SEATD_ACTIVITY_HISTORY_ENTRIES", String(FEWER)])
        .activityHistoryEntries,
    ).toBe(FEWER);
  });

  test("refuses a bound that is not a whole number of at least one", () => {
    expect(() => load(["HOME", "/home/tester"], ["SEATD_ACTIVITY_HISTORY_ENTRIES", "0"])).toThrow(
      "SEATD_ACTIVITY_HISTORY_ENTRIES must be an integer of at least 1",
    );
  });
});
