import { describe, expect, test } from "bun:test";
import { readActivityEvidence } from "./status-activity-evidence.ts";

const evidence = {
  state: "unknown",
  reason: "Sleeping does not establish application intent.",
  coverage: "tree",
  sampledAt: 3000,
  processCount: 1,
  cpuDeltaTicks: null,
  terminalInputCount: 0,
  uncertainties: ["Detached work may be unobserved."],
} as const;

describe("additive activity evidence", () => {
  test("truthful uncertainty and nullable CPU samples survive decoding", () => {
    expect(readActivityEvidence({ evidence })).toEqual({
      ok: true,
      value: { evidence: { ...evidence, cpuDeltaTicks: undefined } },
    });
    expect(readActivityEvidence({ state: "working" })).toEqual({ ok: true, value: {} });
  });

  test("future evidence enums degrade to unknown without losing the observation", () => {
    expect(
      readActivityEvidence({
        evidence: { ...evidence, state: "paused", coverage: "remote", cpuDeltaTicks: 4 },
      }),
    ).toEqual({
      ok: true,
      value: { evidence: { ...evidence, state: "unknown", coverage: "unknown", cpuDeltaTicks: 4 } },
    });
  });

  test("malformed uncertainty is refused instead of disappearing from the result", () => {
    expect(readActivityEvidence({ evidence: { ...evidence, uncertainties: [1] } })).toMatchObject({
      ok: false,
    });
  });
});
