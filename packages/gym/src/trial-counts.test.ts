import { expect, test } from "bun:test";
import { gymConsumer } from "./_gym-consumer.ts";
import type { TrialsPlan } from "./gym.types.ts";
import { trialCounts } from "./trial-counts.ts";
import type { Attempt, AttemptReceipt } from "./trial-results.ts";

function count(...counts: Parameters<typeof trialCounts>): unknown {
  return gymConsumer({ counts });
}

function attempt(id: string, disposition: Attempt["disposition"] = "graded"): Attempt {
  return { id, subject: "case", attempt: id, baseline: "base", disposition };
}

function plan(...slots: Attempt[]): TrialsPlan {
  return {
    name: "sample",
    replacements: 1,
    maxSteps: 1,
    timeoutMs: 1000,
    batch: { version: 1, slots, capacity: 1, maxActions: slots.length },
  };
}

function receipt(entry: Attempt, reward: number): AttemptReceipt {
  return {
    id: entry.id,
    subject: entry.subject,
    attempt: entry.attempt,
    evidence: "trace",
    observationVersion: "1",
    end: "terminated",
    cleaned: true,
    reward,
  };
}

const first = attempt("first");
const second = attempt("second");
const partial = 0.5;

for (const { name, left, right, correct, wrong, flat } of [
  { name: "all wrong", left: 0, right: 0, correct: 0, wrong: 2, flat: true },
  { name: "all correct", left: 1, right: 1, correct: 2, wrong: 0, flat: true },
  { name: "mixed", left: 0, right: 1, correct: 1, wrong: 1, flat: false },
  { name: "flat partial credit", left: partial, right: partial, correct: 0, wrong: 0, flat: true },
]) {
  test(`raw counts retain both verified grades: ${name}`, () => {
    const rows = [receipt(second, right), receipt(first, left)];
    expect(count(plan(first, second), [first, second], rows)).toEqual({
      expected: 2,
      physical: 2,
      replacements: 0,
      graded: 2,
      correct,
      wrong,
      flat,
      invalid: 0,
      unresolved: 0,
      skipped: 0,
      exclusions: {},
    });
  });
}

test("native zero, absent grade and incomplete evidence never manufacture losses", () => {
  const failed = attempt("error", "invalid");
  const missing = attempt("missing");
  const incomplete = attempt("incomplete");
  const admitted = [failed, missing, incomplete, first];
  const rows = [receipt(failed, 0), missing, { ...receipt(incomplete, 0), evidence: "" }, receipt(first, 0)];
  expect(count(plan(...admitted, second), admitted, rows, admitted.length)).toEqual({
    expected: 5,
    physical: 4,
    replacements: 0,
    graded: 1,
    correct: 0,
    wrong: 1,
    flat: true,
    invalid: 2,
    unresolved: 1,
    skipped: 1,
    exclusions: {
      error: "invalid",
      missing: "missing-grade",
      incomplete: "invalid-receipt",
      second: "skipped",
    },
  });
});

test("interruption does not authorize a skip or count a fenced zero", () => {
  const fenced = attempt("first", "fenced");
  expect(count(plan(first, second), [fenced], [receipt(fenced, 0)])).toMatchObject({
    expected: 2,
    physical: 1,
    graded: 0,
    wrong: 0,
    flat: false,
    unresolved: 2,
    skipped: 0,
    exclusions: { first: "fenced", second: "unallocated" },
  });
});

test("a late original affects only physical counts and cannot fill another slot twice", () => {
  const original = attempt("first", "invalid");
  const replacement = { ...first, attempt: "retry", supersedes: original.attempt };
  const history = [original, replacement];
  const rows = [receipt(replacement, 1), receipt(original, 0)];
  expect(count(plan(first), history, rows)).toMatchObject({
    expected: 1,
    physical: 2,
    replacements: 1,
    graded: 1,
    correct: 1,
    wrong: 0,
    invalid: 0,
  });
  expect(() => trialCounts(plan(first, second), history, [...rows, receipt(replacement, 1)])).toThrow(
    "Duplicate",
  );
});
