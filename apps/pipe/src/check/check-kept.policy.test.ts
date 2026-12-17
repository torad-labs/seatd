import { expect, test } from "bun:test";
import { keptRunsText, observationsOf, readKeptRuns } from "./check-kept.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";

/*
 * What a kept run holds so its questions can be answered again later. This protects that every scenario run reads
 * back as it was written, and that a line or a run that cannot be read is left out, never guessed at.
 */

const RUNS: readonly ScenarioRun[] = [
  {
    name: "sendNow",
    first: { label: "the first message", uuid: "u-1", marker: "sc-1", reply: "DONE" },
    steered: { label: "the steered message", uuid: "u-2", marker: "sc-2", reply: "ALPHA" },
    later: undefined,
    sendNow: { label: "Send now", requestId: "r-1" },
    anchorAt: 1200,
    endAt: 9000,
    stopped: "the agent did not reply DONE within 300 s",
  },
  {
    name: "parallelCommands",
    first: undefined,
    steered: undefined,
    later: undefined,
    sendNow: undefined,
    anchorAt: undefined,
    endAt: 12_000,
    stopped: undefined,
  },
];

test("every scenario run reads back as it was kept", () => {
  expect(readKeptRuns(keptRunsText({ harness: "antigravity", runs: RUNS }))).toEqual({
    harness: "antigravity",
    runs: RUNS,
  });
});

test("a run of no known scenario, or a file naming no harness, is left out rather than guessed", () => {
  const text = JSON.stringify({ harness: "antigravity", runs: [{ name: "renamedScenario", endAt: 1 }] });

  expect(readKeptRuns(text)).toEqual({ harness: "antigravity", runs: [] });
  expect(readKeptRuns("{}")).toBeUndefined();
});

test("a kept timeline reads each whole observation and skips what is not one", () => {
  const lines = [
    JSON.stringify({ at: 5, source: "toAgent", record: { method: "session/prompt" } }),
    "not json",
    JSON.stringify({ at: 6, source: "elsewhere", record: {} }),
    JSON.stringify({ at: 7, source: "transcript", record: { type: "USER_INPUT" } }),
  ];

  expect(observationsOf(lines.join("\n"))).toEqual([
    { at: 5, source: "toAgent", record: { method: "session/prompt" } },
    { at: 7, source: "transcript", record: { type: "USER_INPUT" } },
  ]);
});
