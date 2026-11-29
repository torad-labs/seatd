import { describe, expect, test } from "bun:test";
import type { StatusActivity } from "@seatd/protocol/verb-results-status";
import { statusActivityWire } from "./status-activity.policy.ts";

const activity: StatusActivity = {
  state: "working",
  source: "process",
  observedAt: 3000,
  lastOutputAt: undefined,
  evidence: {
    state: "unknown",
    reason: "Sleeping does not establish intent.",
    coverage: "tree",
    sampledAt: 3000,
    processCount: 1,
    cpuDeltaTicks: undefined,
    terminalInputCount: 0,
    uncertainties: ["Detached work may be unobserved."],
  },
};

describe("CLI activity evidence", () => {
  test("nullable CPU samples and truthful uncertainty survive machine-readable status", () => {
    expect(statusActivityWire(activity)).toMatchObject({
      state: "working",
      lastOutputAt: null,
      evidence: { ...activity.evidence, cpuDeltaTicks: null },
    });
  });
});
