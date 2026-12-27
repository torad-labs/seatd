import { expect, test } from "bun:test";
import { parseSignalRules, type Rule } from "./signal-rules.policy.ts";
import { MemorySignalStore } from "./signal-store.memory.ts";
import type {
  AllocationPage,
  ReactionTapDelta,
  ScalarMap,
  SignalRecipient,
  SignalStore,
  SignalSubscription,
  TapDelta,
} from "./signals.types.ts";

const rule: Rule = {
  on: "inspection.finished",
  issuer: "inspector",
  suite: "format@1",
  translate: { good: "pass", bad: "fail" },
  label: "inspection@1",
  values: { pass: 1, fail: 0 },
  credit: { via: "operation.decision", role: "editor", policy: "isolated@1" },
};
const delayed: Rule = {
  ...rule,
  on: "followup.finished",
  issuer: "auditor",
  suite: "repeat@1",
  label: "regression@1",
  translate: { repeated: "regressed" },
  values: { regressed: -1 },
};
const address = { run: "run", subscriber: "learning", revision: 1 };
// A producer publishes a JSON binding; the subscriber must be able to replay it without the producer.
function binding(signals: readonly Rule[] = [rule, delayed]): SignalSubscription {
  const producer = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `import { bindSignals } from "@seatd/signals";
      const declaration = await Bun.stdin.json();
      console.log(JSON.stringify(bindSignals(declaration)));`,
    ],
    cwd: import.meta.dir,
    stdin: new TextEncoder().encode(JSON.stringify({ ...address, retention: 128, signals })),
  });
  if (!producer.success) {
    throw new Error(producer.stderr.toString());
  }
  return JSON.parse(producer.stdout.toString());
}
const subscription = binding();
const winner = { id: "d2", actor: "editor", mode: "model", role: "editor", checkpoint: "release-2" };
const contributor: SignalRecipient = { ...winner, id: "d3", checkpoint: "release-3" };
const THIRD = 3;
const FOURTH = 4;

function receipt(
  cursor: number,
  fields: ScalarMap,
  causality: readonly SignalRecipient[] = [winner],
): ReactionTapDelta {
  return {
    source: "reaction",
    seq: cursor,
    cursor,
    sign: 1,
    fields: {
      "input.kind": "receipt",
      operation: "change-2",
      action: rule.on,
      version: 1,
      subject: "document-2",
      suite: rule.suite,
      issuer: rule.issuer,
      code: "good",
      split: "train",
      "receipt.fields.applied": "bytes",
      "receipt.fields.proposed": "bytes",
      "receipt.fields.baselineClean": true,
      "receipt.fields.unassisted": true,
      "receipt.fields.completeContributors": true,
      ...fields,
    },
    causality,
  };
}

function ingest(store: SignalStore, ...deltas: TapDelta[]): void {
  const through = Math.max(...deltas.map((delta) => delta.cursor));
  store.ingestPage(address, { acknowledged: 0, head: through, through, deltas });
}

function read(store: SignalStore, after = 0): AllocationPage {
  return store.page({ ...address, after, limit: 32 });
}

test("a delayed verdict follows the applied decision rather than the latest checkpoint", () => {
  const store = new MemorySignalStore();
  store.register(subscription);
  const first = { ...winner, id: "d1", checkpoint: "release-1" };
  ingest(
    store,
    receipt(1, { operation: "change-1", subject: "document-1", code: "bad" }, [first]),
    receipt(2, {}, [winner, winner]),
    receipt(THIRD, { operation: "change-3", subject: "document-3" }, [contributor]),
    receipt(FOURTH, { issuer: delayed.issuer, suite: delayed.suite, action: delayed.on, code: "repeated" }),
  );
  expect(read(store).changes.filter(({ kind }) => kind === "allocation")).toMatchObject([
    { rule: rule.label, recipient: first, value: 0 },
    { rule: rule.label, recipient: winner, value: 1 },
    { rule: rule.label, recipient: contributor, value: 1 },
    { rule: delayed.label, recipient: winner, value: -1, subject: "document-2" },
  ]);
});

test("an ineligible counter-report disputes the same unit in either order, never an adjacent version", () => {
  for (const reports of [
    [receipt(1, {}), receipt(2, { code: "bad" }, [])],
    [receipt(1, { code: "bad" }, []), receipt(2, {})],
  ]) {
    const store = new MemorySignalStore();
    store.register(subscription);
    ingest(store, ...reports, receipt(THIRD, { version: 2 }));
    const page = read(store);
    const active = page.changes.filter(({ version }) => version === 1);
    expect(active.at(-1)).toMatchObject({ kind: "exclusion", reason: "disputed", sign: 1 });
    expect(
      active.filter(({ kind }) => kind === "allocation").reduce((sum, change) => sum + change.sign, 0),
    ).toBe(0);
    expect(page.changes.at(-1)).toMatchObject({ version: 2, kind: "allocation", value: 1 });
    ingest(store, receipt(FOURTH, {}));
    expect(read(store, page.through).changes).toEqual([]);
  }
});

test("a restricted report cannot disclose or contradict the learning unit", () => {
  const store = new MemorySignalStore();
  store.register(subscription);
  ingest(store, receipt(1, {}));
  const before = read(store);
  ingest(store, receipt(2, { split: "exam", code: "bad" }, [contributor]));
  expect(read(store, before.through).changes).toMatchObject([
    { kind: "exclusion", reason: "restricted-split", operation: "", subject: "" },
  ]);
});

test("unapproved reports cannot label a decision; incomplete groups cannot redistribute a missing share", () => {
  const store = new MemorySignalStore();
  const credit = { ...rule.credit, policy: "shared@1", weights: { d2: THIRD, d3: 1 } } as const;
  store.register(binding([{ ...rule, credit }]));
  ingest(store, receipt(1, { issuer: "client" }));
  const first = read(store);
  expect(first.changes).toMatchObject([{ kind: "exclusion", reason: "unapproved-source" }]);
  ingest(store, receipt(2, {}, [winner, winner]));
  expect(read(store, first.through).changes).toMatchObject([
    { kind: "exclusion", sign: -1 },
    { kind: "label", label: "pass" },
    { kind: "exclusion", reason: "incomplete-contributors" },
  ]);
});

test("binding checks grants, mappings, policy and denominators before subscribing", () => {
  const denied = subscription.fields.filter((field) => field !== "operation.decision");
  expect(() => parseSignalRules([rule], denied)).toThrow();
  expect(() => parseSignalRules([{ ...rule, values: { pass: 1 } }], subscription.fields)).toThrow();
  for (const weights of [{ d2: 0 }, { d2: -1 }, { d2: Number.POSITIVE_INFINITY }]) {
    const credit = { ...rule.credit, policy: "shared@1", weights };
    expect(() => parseSignalRules([{ ...rule, credit }], subscription.fields)).toThrow();
  }
  expect(parseSignalRules(subscription.signals, subscription.fields)).toEqual([...subscription.signals]);
});

test("an authorized correction retracts only its version and does not cross a delayed channel", () => {
  const store = new MemorySignalStore();
  store.register(subscription);
  ingest(
    store,
    receipt(1, {}),
    receipt(2, { issuer: delayed.issuer, suite: delayed.suite, action: delayed.on, code: "repeated" }),
  );
  const original = read(store);
  const withdrawal = {
    source: "annotation",
    version: 1,
    key: "document-2",
    operation: "change-2",
    kind: delayed.on,
    status: "disputed",
    sign: -1,
    fields: {},
  } as const;
  ingest(store, { ...withdrawal, cursor: THIRD }, { ...withdrawal, cursor: FOURTH });
  expect(read(store, original.through).changes).toMatchObject([
    { rule: delayed.label, kind: "allocation", sign: -1, recipient: winner },
    { rule: delayed.label, kind: "label", sign: -1 },
    { rule: delayed.label, kind: "exclusion", sign: 1, reason: "disputed" },
  ]);
});

test("path weights follow verified operands, not delivery order or duplicated provenance", () => {
  const store = new MemorySignalStore();
  const credit = {
    ...rule.credit,
    policy: "weighted@1",
    weights: { $subject: THIRD, $contributor: 1 },
  } as const;
  store.register(binding([{ ...rule, credit }]));
  const primary = { ...winner, path: "subject" } as const;
  const secondary = { ...contributor, checkpoint: winner.checkpoint, path: "contributor" } as const;
  ingest(store, receipt(1, {}, [secondary, primary, secondary]));
  expect(read(store).changes.filter((change) => change.kind === "allocation")).toMatchObject([
    { recipient: primary, value: 0.75 },
    { recipient: secondary, value: 0.25 },
  ]);
});

test("only the authenticated model role with matching applied evidence earns direct credit", () => {
  for (const edge of [
    { ...winner, actor: "host" },
    { ...winner, actor: "rule", mode: "rule" },
    { ...winner, mode: "human" },
    { ...winner, mode: "control" },
    { ...winner, mode: "shadow" },
    { ...winner, actor: "other" },
    { ...winner, mode: "" },
  ]) {
    const store = new MemorySignalStore();
    store.register(subscription);
    ingest(store, receipt(1, {}, [edge]));
    expect(read(store).changes).toMatchObject([
      { kind: "label", label: "pass" },
      { kind: "exclusion", reason: "not-model-owned" },
    ]);
  }
});

test("a valid result remains labelled when attribution is not justified", () => {
  const cases: readonly [string, string | boolean, string][] = [
    ["proposed", "other", "changed-effect"],
    ["applied", "", "changed-effect"],
    ["baselineClean", false, "unverified-baseline"],
    ["unassisted", false, "intervention"],
    ["completeContributors", false, "incomplete-contributors"],
  ];
  for (const [field, value, reason] of cases) {
    const store = new MemorySignalStore();
    store.register(subscription);
    ingest(store, receipt(1, { [`receipt.fields.${field}`]: value }));
    expect(read(store).changes).toMatchObject([
      { kind: "label", label: "pass" },
      { kind: "exclusion", reason },
    ]);
  }
});

test("late evidence of assistance retracts the share without withdrawing the artifact verdict", () => {
  const store = new MemorySignalStore();
  store.register(subscription);
  ingest(store, receipt(1, {}));
  const prior = read(store);
  ingest(store, receipt(2, { "receipt.fields.unassisted": false }));
  expect(read(store, prior.through).changes).toMatchObject([
    { kind: "allocation", sign: -1 },
    { kind: "exclusion", reason: "intervention", sign: 1 },
  ]);
});

test("untrusted reports and terminal claims cannot create either a positive or negative label", () => {
  const invalid: readonly ScalarMap[] = [
    { "input.kind": "terminal" },
    { issuer: "anonymous" },
    { suite: "other" },
    { code: "" },
  ];
  for (const fields of invalid) {
    const store = new MemorySignalStore();
    store.register(subscription);
    ingest(store, receipt(1, fields));
    expect(read(store).changes.every((change) => change.kind === "exclusion")).toBe(true);
  }
});

test("a restricted link reports only the blocker, not an exam identity or a contradiction", () => {
  for (const restriction of ["restricted-report", "restricted-effect", "restricted-decision"] as const) {
    const store = new MemorySignalStore();
    store.register(subscription);
    ingest(store, receipt(1, {}));
    const original = read(store);
    ingest(store, { ...receipt(2, { event: rule.on, code: "bad", subject: "private" }), restriction });
    const { changes } = read(store, original.through);
    expect(changes).toMatchObject([
      { kind: "exclusion", reason: restriction, operation: "", subject: "", sign: 1 },
    ]);
    expect(JSON.stringify(changes)).not.toContain("private");
  }
});

test("the applying tool cannot choose or replace the serving identity", () => {
  const store = new MemorySignalStore();
  store.register(subscription);
  ingest(store, receipt(1, { "receipt.fields.servedCheckpoint": "counterfeit" }));
  expect(read(store).changes.at(-1)).toMatchObject({ kind: "allocation", recipient: winner });
  ingest(store, receipt(2, { operation: "unverified", "receipt.fields.servedCheckpoint": winner.checkpoint },
    [{ ...winner, mode: "unverified", checkpoint: "" }]));
  expect(read(store).changes.at(-1)).toMatchObject({ kind: "exclusion", reason: "not-model-owned" });
});
