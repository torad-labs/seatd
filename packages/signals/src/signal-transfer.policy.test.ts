import { expect, test } from "bun:test";
import { bindSignals } from "./signal-rules.policy.ts";
import { MemorySignalStore } from "./signal-store.memory.ts";
import { transferValue } from "./signal-transfer.policy.ts";
import type { ReactionTapDelta } from "./signals.types.ts";

const author = {
  id: "design:2",
  actor: "designer",
  role: "designer",
  checkpoint: "revision-4",
  mode: "model",
  path: "subject",
} as const;

function replica(seed: string) {
  const shared = {
    start: author.checkpoint,
    tasks: "route-set",
    sampling: "balanced",
    conditions: "empty-cache",
    diagnostic: "route-probe",
    interactions: 30,
    updates: 2,
    expected: 20,
    evaluated: 20,
    cost: 1,
  };
  return {
    seed,
    authored: { ...shared, recipe: "lesson-7", learner: "a-" + seed, before: 8, after: 13 },
    control: { ...shared, recipe: "standard", learner: "b-" + seed, before: 10, after: 12 },
  };
}

const first = replica("east");
const second = replica("west");
const panel = {
  split: "training",
  recipe: first.authored.recipe,
  reference: first.control.recipe,
  diagnostic: first.authored.diagnostic,
  operation: "admitted-7",
  version: 1,
  decision: author.id,
  role: author.role,
  checkpoint: author.checkpoint,
  qualityPassed: true,
  uncertainty: 0.5,
  pairs: [first, second],
};

function receipt(comparison: unknown, split = panel.split): ReactionTapDelta {
  return {
    source: "reaction",
    sign: 1,
    cursor: 1,
    seq: 1,
    causality: [author],
    fields: {
      "input.kind": "receipt",
      subject: panel.recipe,
      operation: panel.operation,
      version: panel.version,
      split,
      "receipt.fields.comparison": JSON.stringify(comparison),
    },
  };
}

test("only replicated training comparisons credit the admitted designer, not the same model playing", () => {
  const report = receipt(panel);
  const player = { ...author, id: "play:8", role: "player" };
  expect(transferValue(report, player)).toBeUndefined();
  expect(transferValue(receipt({ clean: 20 }), author)).toBeUndefined();
  expect(transferValue(receipt(panel, "exam"), author)).toBeUndefined();
  expect(transferValue(report, author)).toBeCloseTo(15);
});

test("invalid attribution, sampling, coverage or quality leaves the comparison unresolved", () => {
  for (const patch of [
    { split: "exam" },
    { operation: "other" },
    { version: 2 },
    { recipe: "other" },
    { checkpoint: "later" },
    { decision: "later" },
    { qualityPassed: false },
    { uncertainty: -1 },
    { pairs: [first] },
    { pairs: [first, first] },
    { pairs: [first, { ...second, control: null }] },
  ]) {
    expect(transferValue(receipt({ ...panel, ...patch }), author)).toBeUndefined();
  }
  for (const mismatch of [
    { start: "later" },
    { learner: first.authored.learner },
    { tasks: "other" },
    { conditions: "warm-cache" },
    { sampling: "biased" },
    { diagnostic: "other" },
    { interactions: 31 },
    { updates: 1 },
    { evaluated: 19 },
    { before: -1 },
    { after: 21 },
  ]) {
    const control = { ...second.control, ...mismatch };
    const pairs = [first, { ...second, control }];
    expect(transferValue(receipt({ ...panel, pairs }), author)).toBeUndefined();
  }
});

test("a measured zero or loss is not a missing comparison", () => {
  const pairs = panel.pairs.map((item) => ({ ...item, authored: { ...item.authored, after: 10 } }));
  expect(transferValue(receipt({ ...panel, pairs }), author)).toBe(0);
  const losses = pairs.map((item) => ({ ...item, authored: { ...item.authored, after: 9 } }));
  expect(transferValue(receipt({ ...panel, pairs: losses }), author)).toBeCloseTo(-5);
});

test("a teaching channel issues the measured gain, never the mapped player score", () => {
  const store = new MemorySignalStore();
  const subscription = bindSignals({
    run: "transfer", subscriber: "author", revision: 1, retention: 32,
    signals: [{
      on: "practice.assessed", issuer: "panel", suite: "transfer@1",
      label: "teaching@1", translate: { complete: "covered" }, values: { covered: 1 },
      credit: { via: "operation.decision", role: author.role, policy: "transfer@1" },
    }],
  });
  store.register(subscription);
  function assess(cursor: number, comparison: unknown): void {
    const report = receipt(comparison);
    const fields = {
      ...report.fields, issuer: "panel", suite: "transfer@1", event: "practice.assessed", code: "complete",
      "receipt.fields.servedCheckpoint": author.checkpoint, "receipt.fields.unassisted": true,
      "receipt.fields.completeContributors": true,
    };
    store.ingestPage(subscription, {
      acknowledged: 0, head: cursor, through: cursor, deltas: [{ ...report, cursor, fields }],
    });
  }
  assess(1, { player: "won" });
  const missing = store.page({ ...subscription, after: 0, limit: 32 });
  expect(missing.changes).toMatchObject([{ kind: "label" }, { kind: "exclusion", reason: "missing-comparison" }]);
  assess(2, panel);
  const measured = store.page({ ...subscription, after: missing.through, limit: 32 });
  expect(measured.changes).toMatchObject([
    { kind: "exclusion", sign: -1 },
    { kind: "allocation", recipient: author },
  ]);
  const award = measured.changes.at(-1);
  if (award?.kind !== "allocation") {
    throw new Error("Missing transfer measurement");
  }
  expect(award.value).toBeCloseTo(15);
});
