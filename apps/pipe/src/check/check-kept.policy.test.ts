import { expect, test } from "bun:test";
import { keptRunsText, observationsOf, readKeptRuns } from "./check-kept.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import { NOTHING_SENT } from "./check-send.service.ts";

/*
 * What a kept run holds so its questions can be answered again later. This protects that every scenario run reads
 * back as it was written, and that a line or a run that cannot be read is left out, never guessed at.
 */

const RUNS: readonly ScenarioRun[] = [
  {
    ...NOTHING_SENT,
    name: "sendNow",
    first: { label: "the first message", uuid: "u-1", marker: "sc-1", reply: "DONE" },
    steered: { label: "the steered message", uuid: "u-2", marker: "sc-2", reply: "ALPHA" },
    sendNow: { label: "Send now", requestId: "r-1" },
    anchorAt: 1200,
    endAt: 9000,
    stopped: "the agent did not reply DONE within 300 s",
  },
  { ...NOTHING_SENT, name: "parallelCommands", endAt: 12_000 },
  {
    ...NOTHING_SENT,
    name: "changeStopTask",
    change: {
      model: "claude-antigravity--gem-4-neon",
      effort: "low",
      modelRequest: { label: "the model change", requestId: "r-2" },
      effortRequest: { label: "the effort change", requestId: "r-3" },
    },
    stopTask: { label: "the task's stop", requestId: "r-4" },
    endAt: 15_000,
  },
  { ...NOTHING_SENT, name: "changeSubagent", endAt: 16_000, notApplicable: "agy offers no other model" },
  {
    ...NOTHING_SENT,
    name: "changeBackground",
    endAt: 17_000,
    trouble: { verdict: "failed", note: "no rest" },
  },
  {
    ...NOTHING_SENT,
    name: "changeEndlessWait",
    stopTask: { label: "the task's stop", requestId: "r-5" },
    endAt: 18_000,
  },
];

test("kept runs round-trip recognized scenarios, ignoring obsolete names and rejecting a missing harness", () => {
  expect(readKeptRuns(keptRunsText({ harness: "antigravity", runs: RUNS }))).toEqual({
    harness: "antigravity",
    runs: RUNS,
  });
  const text = JSON.stringify({ harness: "antigravity", runs: [{ name: "renamedScenario", endAt: 1 }] });

  expect(readKeptRuns(text)).toEqual({ harness: "antigravity", runs: [] });
  expect(readKeptRuns("{}")).toBeUndefined();
});

test("a kept timeline reads each whole observation and skips what is not one", () => {
  const lines = [
    JSON.stringify({ at: 5, source: "toAgent", record: { event: "user" } }),
    "not json",
    JSON.stringify({ at: 6, source: "elsewhere", record: {} }),
    JSON.stringify({ at: 7, source: "transcript", record: { type: "USER_INPUT" } }),
  ];

  expect(observationsOf(lines.join("\n"))).toEqual([
    { at: 5, source: "toAgent", record: { event: "user" } },
    { at: 7, source: "transcript", record: { type: "USER_INPUT" } },
  ]);
});
