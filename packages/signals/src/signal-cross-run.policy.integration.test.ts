import { expect, test } from "bun:test";
import { binding, receipt, rule } from "./_signal-credit.ts";
import { withLedger } from "./_signal-ledger-file.ts";
import { SqliteSignalStore } from "./signal-store.sqlite.ts";
import type { Rule, SignalRecipient, SignalSubscription, TapDelta } from "./signals.types.ts";

const PAGE_LIMIT = 32;
const HALF_WEIGHT = 0.5;
const INTERACTIONS = 30;
const EXPECTED_COUNT = 20;
const AUTHORED_BEFORE = 8;
const AUTHORED_AFTER = 13;
const CONTROL_BEFORE = 10;
const CONTROL_AFTER = 12;
const PANEL_UNCERTAINTY = 0.5;
const TRANSFER_GAIN = 15;
const CURSOR_THREE = 3;
const CURSOR_FOUR = 4;

const parentDecision: SignalRecipient = {
  id: "parentChoose:1",
  actor: "editor",
  role: "editor",
  checkpoint: "ckpt-parent-1",
  mode: "model",
  path: "subject",
};

const childDecision: SignalRecipient = {
  id: "childChoose:1",
  actor: "editor",
  role: "editor",
  checkpoint: "ckpt-parent-1",
  mode: "model",
  path: "subject",
};

interface ReplicaArm {
  readonly start: string;
  readonly tasks: string;
  readonly sampling: string;
  readonly conditions: string;
  readonly diagnostic: string;
  readonly interactions: number;
  readonly updates: number;
  readonly expected: number;
  readonly evaluated: number;
  readonly cost: number;
  readonly recipe: string;
  readonly learner: string;
  readonly before: number;
  readonly after: number;
}

interface ReplicaPair {
  readonly seed: string;
  readonly authored: ReplicaArm;
  readonly control: ReplicaArm;
}

function replicaPair(seed: string, subject: string, checkpoint: string): ReplicaPair {
  const baseArm = {
    start: checkpoint,
    tasks: "eval-set",
    sampling: "balanced",
    conditions: "clean",
    diagnostic: "probe@1",
    interactions: INTERACTIONS,
    updates: 2,
    expected: EXPECTED_COUNT,
    evaluated: EXPECTED_COUNT,
    cost: 1,
  };
  return {
    seed,
    authored: {
      ...baseArm,
      recipe: subject,
      learner: `a-${seed}`,
      before: AUTHORED_BEFORE,
      after: AUTHORED_AFTER,
    },
    control: {
      ...baseArm,
      recipe: "control-recipe",
      learner: `c-${seed}`,
      before: CONTROL_BEFORE,
      after: CONTROL_AFTER,
    },
  };
}

function buildPairedComparison(operation: string, subject: string, decision: SignalRecipient): string {
  return JSON.stringify({
    split: "train",
    recipe: subject,
    reference: "control-recipe",
    diagnostic: "probe@1",
    operation,
    version: 1,
    decision: decision.id,
    role: decision.role,
    checkpoint: decision.checkpoint,
    qualityPassed: true,
    uncertainty: PANEL_UNCERTAINTY,
    pairs: [replicaPair("s1", subject, decision.checkpoint), replicaPair("s2", subject, decision.checkpoint)],
  });
}

function crossRunSubscription(): SignalSubscription {
  const sharedRule: Rule = {
    ...rule,
    on: "shared.finished",
    issuer: "sharedInspector",
    suite: "shared@1",
    label: "shared@1",
    credit: {
      via: "operation.decision",
      role: "editor",
      policy: "shared@1",
      weights: { $subject: 1, $contributor: 1 },
    },
  };
  const transferRule: Rule = {
    ...rule,
    on: "transfer.finished",
    issuer: "transferInspector",
    suite: "transfer@1",
    label: "transfer@1",
    credit: { via: "operation.decision", role: "editor", policy: "transfer@1" },
  };
  const rawBinding = binding([rule, sharedRule, transferRule]);
  return { ...rawBinding, fields: [...rawBinding.fields, "receipt.fields.comparison"].toSorted() };
}

function buildCrossRunDeltas(): readonly TapDelta[] {
  return [
    receipt(1, { operation: "child-op-1", subject: "slot-a" }, [parentDecision]),
    receipt(
      2,
      {
        operation: "child-op-2",
        action: "shared.finished",
        issuer: "sharedInspector",
        subject: "child-patch",
        suite: "shared@1",
      },
      [childDecision, { ...parentDecision, path: "contributor" }],
    ),
    receipt(
      CURSOR_THREE,
      {
        operation: "child-op-3",
        action: "transfer.finished",
        issuer: "transferInspector",
        subject: "recipe-alpha",
        suite: "transfer@1",
        "receipt.fields.comparison": buildPairedComparison("child-op-3", "recipe-alpha", parentDecision),
      },
      [parentDecision],
    ),
    receipt(
      CURSOR_FOUR,
      {
        operation: "child-op-4",
        action: "shared.finished",
        issuer: "sharedInspector",
        subject: "mixed-patch",
        suite: "shared@1",
      },
      [childDecision, { ...parentDecision, checkpoint: "ckpt-diverged", path: "contributor" }],
    ),
  ];
}

test("cross-run isolated@1, shared@1, and transfer@1 projections allocate credit idempotently and reject mixed checkpoints", async () => {
  const sub = crossRunSubscription();
  const deltas = buildCrossRunDeltas();

  await withLedger((dbPath) => {
    using store = new SqliteSignalStore(dbPath);
    store.register(sub);
    store.ingestPage(sub, { acknowledged: 0, head: deltas.length, through: deltas.length, deltas });
    const page = store.page({ ...sub, after: 0, limit: PAGE_LIMIT });

    expect(page.changes.filter((change) => change.kind === "allocation")).toMatchObject([
      { rule: rule.label, value: 1, recipient: { id: "parentChoose:1" } },
      { rule: "shared@1", value: HALF_WEIGHT, recipient: { id: "childChoose:1", path: "subject" } },
      { rule: "shared@1", value: HALF_WEIGHT, recipient: { id: "parentChoose:1", path: "contributor" } },
      { rule: "transfer@1", value: TRANSFER_GAIN, recipient: { id: "parentChoose:1" } },
    ]);
    expect(page.changes.filter((change) => change.kind === "exclusion")).toMatchObject([
      { rule: "shared@1", reason: "mixed-checkpoints" },
    ]);

    store.ingestPage(sub, { acknowledged: 0, head: deltas.length, through: deltas.length, deltas });
    expect(store.page({ ...sub, after: page.through, limit: PAGE_LIMIT }).changes).toEqual([]);
  });
});
