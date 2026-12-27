import { expect, test } from "bun:test";
import { type Attempt, type AttemptReceipt, reduceTrials, settleTrials, type TrialsPlan } from "./gym.ts";

const REPEATS = 6;
const PREFIX = 4;
const TOTAL: number = REPEATS * 2;

// The collector consumes a manifest produced in the author's process.
function manifest(): TrialsPlan {
  const producer = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `import { trials } from "@seatd/gym";
      console.log(JSON.stringify(trials("sample", await Bun.stdin.json())));`,
    ],
    cwd: import.meta.dir,
    stdin: new TextEncoder().encode(
      JSON.stringify({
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
        repeats: REPEATS,
        replacements: 1,
      }),
    ),
  });
  if (!producer.success) {
    throw new Error(producer.stderr.toString());
  }
  return JSON.parse(producer.stdout.toString());
}
const work = manifest();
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
  const positions = Array.from({ length: REPEATS }, (_, slot) => slot);
  expect(subjects.map((row) => row.slot)).toEqual([...positions, ...positions]);
  expect(new Set(subjects.map((row) => row.policySeed)).size).toBe(TOTAL);
  const resumed = rows.slice(0, REPEATS + 1);
  expect(settleTrials(work, admitted, resumed)).toEqual({
    status: "interrupted",
    missing: admitted.slice(resumed.length).map((trial) => trial.id),
    physical: TOTAL,
  });
  expect(() => reduceTrials(work, resumed)).toThrow("one receipt per trial");
  const completed = reduceTrials(work, [...rows.slice(resumed.length).toReversed(), ...resumed]);
  expect(completed.map((row) => row.id)).toEqual(work.batch.slots.map((slot) => slot.id));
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
  const prefix = admitted.slice(0, PREFIX);
  const rows = prefix.map(receipt);
  expect(settleTrials(work, prefix, rows).status).toBe("interrupted");
  expect(settleTrials(work, prefix, rows, PREFIX).status).toBe("stopped");
  expect(() => settleTrials(work, prefix, rows, PREFIX - 1)).toThrow("skip");
  expect(settleTrials({ ...work, batch: { ...work.batch, slots: [] } }, [], [])).toEqual({ status: "empty" });
});
