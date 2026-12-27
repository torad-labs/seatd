import { expect, test } from "bun:test";
import { bindSignals } from "./signal-rules.policy.ts";
import { SqliteSignalStore } from "./signal-store.sqlite.ts";
import type { ReactionTapDelta, TapDelta } from "./signals.types.ts";

const address = { run: "shipment", subscriber: "quality", revision: 1 };
const subscription = bindSignals({
  ...address,
  retention: 64,
  signals: [
    {
      on: "quality.checked",
      issuer: "inspector",
      suite: "consistency@1",
      label: "quality@1",
      translate: { approved: "pass", denied: "fail" },
      values: { pass: 1, fail: 0 },
      credit: {
        via: "operation.decision",
        role: "packer",
        policy: "shared@1",
        weights: { left: 3, right: 1 },
      },
    },
  ],
});
const left = { id: "left", actor: "packer", role: "packer", mode: "model", checkpoint: "a" };
const right = { id: "right", actor: "packer", role: "packer", mode: "model", checkpoint: "a" };
const delta: ReactionTapDelta = {
  source: "reaction",
  seq: 1,
  sign: 1,
  cursor: 1,
  causality: [right, left, left],
  fields: {
    "input.kind": "receipt",
    operation: "pack",
    action: "quality.checked",
    issuer: "inspector",
    suite: "consistency@1",
    split: "train",
    subject: "shipment",
    version: 1,
    code: "approved",
    "receipt.fields.applied": "sealed",
    "receipt.fields.proposed": "sealed",
    "receipt.fields.baselineClean": true,
    "receipt.fields.unassisted": true,
    "receipt.fields.completeContributors": true,
  },
};

function ingest(store: SqliteSignalStore, report: TapDelta): void {
  store.ingestPage(address, {
    through: report.cursor,
    head: report.cursor,
    acknowledged: store.acknowledged(address),
    deltas: [report],
  });
}

function registerHistorical(store: SqliteSignalStore): void {
  // The sorted grant persisted before serving identity moved to causal decisions.
  store.register({
    ...subscription,
    fields: [
      "action",
      "code",
      "event",
      "input.kind",
      "issuer",
      "operation",
      "operation.decision",
      "receipt.fields.applied",
      "receipt.fields.baselineClean",
      "receipt.fields.completeContributors",
      "receipt.fields.proposed",
      "receipt.fields.servedCheckpoint",
      "receipt.fields.unassisted",
      "split",
      "subject",
      "suite",
      "version",
    ],
  });
}

test("a legacy revision keeps offsets and one share per recipient, retracting each once after upgrade", () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-signals.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing temporary directory");
  }
  const path = `${directory}/signals.sqlite`;
  try {
    let through = 0;
    {
      using store = new SqliteSignalStore(path);
      registerHistorical(store);
      const report = {
        ...delta,
        fields: { ...delta.fields, "receipt.fields.servedCheckpoint": "counterfeit" },
      };
      ingest(store, report);
      ingest(store, { ...report, cursor: 2 });
      store.markAcknowledged(address, 1);
      const first = store.page({ ...address, limit: 32, after: 0 });
      ({ through } = first);
      expect(first.changes).toMatchObject([
        { kind: "label", label: "pass" },
        { kind: "allocation", value: 0.75, recipient: left },
        { kind: "allocation", value: 0.25, recipient: right },
      ]);
      expect(first.changes[1]?.id).not.toBe(first.changes[2]?.id);
    }
    using reopened = new SqliteSignalStore(path);
    reopened.register(subscription);
    expect(reopened.cursor(address)).toBe(2);
    expect(reopened.acknowledged(address)).toBe(1);
    expect(reopened.page({ ...address, limit: 32, after: through }).changes).toEqual([]);
    const dispute = {
      source: "annotation",
      sign: -1,
      cursor: 3,
      status: "disputed",
      key: "shipment",
      kind: "quality.checked",
      operation: "pack",
      version: 1,
      fields: {},
    } as const;
    ingest(reopened, dispute);
    ingest(reopened, { ...dispute, cursor: 4 });
    const last = reopened.page({ ...address, limit: 32, after: through });
    expect(last.changes).toMatchObject([
      { kind: "allocation", sign: -1, recipient: left },
      { kind: "allocation", sign: -1, recipient: right },
      { kind: "label", sign: -1 },
      { kind: "exclusion", sign: 1, reason: "disputed" },
    ]);
    expect(last.gaps).toContainEqual({ reason: "disputed" });
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});

test("an automatic report can precede its applied edges across restart without a second label", () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-origins.XXXXXX"]).stdout.toString().trim();
  if (directory.length === 0) {
    throw new Error("Missing temporary directory");
  }
  const path = `${directory}/views.sqlite`;
  try {
    let after = 0;
    {
      using first = new SqliteSignalStore(path);
      first.register(subscription);
      ingest(first, { ...delta, causality: [] });
      const pending = first.page({ ...address, after, limit: 32 });
      expect(pending.changes).toMatchObject([
        { kind: "label", label: "pass" },
        { kind: "exclusion", reason: "missing-decision" },
      ]);
      after = pending.through;
    }
    using reopened = new SqliteSignalStore(path);
    reopened.register(subscription);
    ingest(reopened, { ...delta, cursor: 2 });
    ingest(reopened, { ...delta, cursor: 3 });
    const resolved = reopened.page({ ...address, after, limit: 32 });
    expect(resolved.changes).toMatchObject([
      { kind: "exclusion", sign: -1 },
      { kind: "allocation", sign: 1, recipient: left },
      { kind: "allocation", sign: 1, recipient: right },
    ]);
    const another = { ...subscription, run: "next" };
    reopened.register(another);
    const switched = {
      ...delta,
      causality: [left, right].map((recipient) => ({ ...recipient, checkpoint: "later" })),
    };
    reopened.ingestPage(another, { through: 1, head: 1, acknowledged: 0, deltas: [switched] });
    const next = reopened.page({ ...another, after: 0, limit: 32 });
    expect(next.changes[1]).toMatchObject({
      kind: "allocation",
      recipient: { id: left.id, checkpoint: "later" },
    });
    expect(next.changes[1]?.id).not.toBe(resolved.changes[1]?.id);
    const replay = reopened.page({ ...address, after: 0, limit: 32 });
    expect(replay.changes.at(-1)).toMatchObject({ recipient: { checkpoint: left.checkpoint } });
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});
