import { expect, test } from "bun:test";
import { type Attempt, type AttemptReceipt, settleTrials, trials } from "./gym.ts";

const work = trials("sample", {
  trials: ["a", "b"].map((id) => ({
    id,
    caseId: id,
    seed: "shared",
    attempt: "first",
    evidenceVersion: "1",
    worldVersion: "1",
  })),
  concurrency: 2,
  maxSteps: 6,
  timeoutMs: 5000,
  repeats: 6,
  replacements: 1,
});
const admitted: Attempt[] = work.batch.slots.map((slot) => ({
  ...slot,
  attempt: slot.id,
  baseline: "original",
  disposition: "graded",
}));

function receipt(entry: Attempt): AttemptReceipt {
  return {
    id: entry.id,
    subject: entry.subject,
    attempt: entry.attempt,
    reward: 0,
    evidence: `proof:${entry.attempt}`,
    observationVersion: "3",
    end: "terminated",
    cleaned: true,
  };
}

test("fresh logical slots restart per group and collect all losses in manifest order", () => {
  const rows = admitted.map(receipt);
  const subjects = rows.map((row) => JSON.parse(row.subject));
  expect(subjects.map((row) => row.slot)).toEqual([0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4, 5]);
  expect(new Set(subjects.map((row) => row.policySeed)).size).toBe(12);
  expect(settleTrials(work, admitted, rows.toReversed())).toEqual({
    status: "complete",
    receipts: rows,
    physical: 12,
  });
});

test("late original cannot displace its replacement, fork or replace a legitimate loss", () => {
  const [first, ...rest] = admitted;
  if (!first) {
    throw new Error("Missing first slot");
  }
  const replacement = { ...first, attempt: "new", supersedes: first.attempt };
  const history: Attempt[] = [{ ...first, disposition: "fenced" }, ...rest, replacement];
  const rows = history.map(receipt).toReversed();
  expect(settleTrials(work, history, rows)).toEqual({
    status: "complete",
    receipts: [replacement, ...rest].map(receipt),
    physical: 13,
  });
  expect(() => settleTrials(work, [...admitted, replacement], rows)).toThrow("Ineligible");
  expect(() => settleTrials(work, [...history, { ...replacement, attempt: "fork" }], rows)).toThrow("forked");
  expect(() => settleTrials(work, admitted, [receipt(first), ...admitted.slice(0, -1).map(receipt)])).toThrow(
    "duplicate",
  );
});

test("interruption and early close are distinct; neither implies a complete batch", () => {
  const prefix = admitted.slice(0, 4);
  const rows = prefix.map(receipt);
  expect(settleTrials(work, prefix, rows).status).toBe("interrupted");
  expect(settleTrials(work, prefix, rows, 4).status).toBe("stopped");
  expect(() => settleTrials(work, prefix, rows, 3)).toThrow("skip");
  expect(settleTrials({ ...work, batch: { ...work.batch, slots: [] } }, [], [])).toEqual({ status: "empty" });
});
