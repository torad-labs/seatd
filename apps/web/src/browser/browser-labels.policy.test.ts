import { describe, expect, test } from "bun:test";
import { readListResult } from "@seatd/protocol/verb-results-roster";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { activityDetails, activityLabel, rosterLabel } from "./browser-labels.policy.ts";

const status: StatusResult = {
  seat: "a",
  process: { pid: 1, hasExited: false, exitCode: undefined, signal: undefined },
  processSource: "process",
  screen: undefined,
  screenSource: "none",
  episode: undefined,
  episodeSource: "none",
  declaration: undefined,
  declarationSource: "none",
  lastAssistant: { text: "", source: "none" },
};

describe("browser activity evidence", () => {
  test("unknown intent has an honest compact label instead of the legacy working projection", () => {
    expect(
      activityLabel({
        ...status,
        activity: {
          state: "working",
          source: "process",
          observedAt: 1000,
          lastOutputAt: undefined,
          evidence: {
            state: "unknown",
            reason: "Sleeping does not establish intent.",
            sampledAt: 1000,
            coverage: "tree",
            processCount: 1,
            cpuDeltaTicks: 0,
            terminalInputCount: 0,
            uncertainties: ["Detached work may be unobserved."],
          },
        },
      }),
    ).toBe("unknown");
  });

  test("an older daemon's activity and a daemon predating activity remain readable", () => {
    expect(
      activityLabel({
        ...status,
        activity: { state: "waiting", source: "profile", observedAt: 1000, lastOutputAt: undefined },
      }),
    ).toBe("waiting");
    expect(activityLabel(status)).toBe("running");
    expect(activityLabel({ ...status, process: { ...status.process, hasExited: true } })).toBe("dead");
  });
});

describe("a seat whose program left the seat's limits", () => {
  const moved: StatusResult = { ...status, hasChangedScope: true };

  test("says so beside its activity and in its details, and no other seat does", () => {
    expect(activityLabel(moved)).toBe("running, changed scope");
    expect(activityDetails(moved)).toContain("its limits no longer hold the program");
    expect(activityLabel(status)).toBe("running");
    expect(activityDetails(status)).not.toContain("limits");
  });

  test("says so in the seat list, as the daemon lists it", () => {
    const list = readListResult({
      seats: [
        { seat: "moved", pid: 1, changedScope: true },
        { seat: "kept", pid: 2 },
      ],
    });
    if (!list.ok) {
      throw new Error(list.error.reason);
    }
    expect(list.value.seats.map(rosterLabel)).toEqual(["moved, changed scope", "kept"]);
  });
});
