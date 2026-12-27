import { expect, test } from "bun:test";
import type { ExportGrant, NativeSpan } from "./signal-export.policy.ts";
import { bindSignals } from "./signal-rules.policy.ts";
import { SqliteSignalStore } from "./signal-store.sqlite.ts";
import { SignalSubscriber } from "./signal-subscriber.service.ts";
import type {
  ReactionTapDelta,
  SubscriptionAddress,
  TapAckRequest,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "./signals.types.ts";

const address = { run: "assembly", subscriber: "reader", revision: 1 };
const subscription = bindSignals({
  ...address,
  retention: 32,
  signals: [
    {
      on: "verified",
      issuer: "inspector",
      suite: "audit@1",
      label: "audit@1",
      translate: { valid: "pass", error: "fail" },
      values: { pass: 1, fail: 0 },
      credit: { via: "operation.decision", role: "writer", policy: "isolated@1" },
    },
  ],
});
const pins = {
  run: address.run,
  operation: "first",
  subject: "first",
  version: 1,
  reference: "native-1",
  decision: "write:1",
  checkpoint: "policy-1",
  context: "visible-1",
  route: "standard",
  tokenizer: "tokens-1",
  template: "template-1",
} as const;
const span: NativeSpan = { ...pins, terminal: true, prompt: [1], generated: [2], mask: [true] };

function evidence(cursor: number, subject: string, code: string): ReactionTapDelta {
  return {
    source: "reaction",
    cursor,
    seq: cursor,
    sign: 1,
    fields: {
      "input.kind": "receipt",
      operation: subject,
      event: "verified",
      issuer: "inspector",
      suite: "audit@1",
      version: 1,
      split: "train",
      subject,
      code,
      "receipt.fields.applied": "verified-bytes",
      "receipt.fields.proposed": "verified-bytes",
      "receipt.fields.baselineClean": true,
      "receipt.fields.unassisted": true,
      "receipt.fields.completeContributors": true,
    },
    causality: [
      { id: pins.decision, checkpoint: pins.checkpoint, mode: "model", role: "writer", actor: "writer" },
    ],
  };
}

function issue(allocation: string): ExportGrant {
  return {
    ...pins,
    allocation,
    consumer: "downstream",
    purpose: "demonstration",
    split: "train",
    revoked: false,
    allowTokens: true,
    allowBehavior: false,
    vocabulary: 8,
  };
}

function publish(
  store: SqliteSignalStore,
  grant: ExportGrant,
  capture: NativeSpan = span,
  view: SubscriptionAddress = address,
): string {
  const result = store.exports.publish(view, grant, capture);
  if (result.status !== "pending") {
    throw new Error("Expected a pending export");
  }
  return result.delivery;
}

function allocations(store: SqliteSignalStore): [string, string] {
  store.register(subscription);
  store.ingestPage(address, {
    through: 2,
    head: 2,
    acknowledged: 0,
    deltas: [evidence(1, "first", "valid"), evidence(2, "second", "valid")],
  });
  const page = store.page({ ...address, after: 0, limit: 32 });
  const [first, second] = page.changes.filter((entry) => entry.kind === "allocation");
  if (!(first && second)) {
    throw new Error("Missing verified allocations");
  }
  return [first.id, second.id];
}

function correctFirst(store: SqliteSignalStore): void {
  const correctionCursor = 3;
  const correction = evidence(correctionCursor, "first", "error");
  const page = { through: correctionCursor, head: correctionCursor, acknowledged: 0, deltas: [correction] };
  store.ingestPage(address, page);
  store.ingestPage(address, page);
}

const delayed: typeof subscription = { ...subscription, subscriber: "delayed" };
const pageLimit = 32;

function feed(reports: readonly ReactionTapDelta[]): TapDeltaSource {
  return {
    deltas({ after, limit }: TapDeltaRequest): Promise<TapDeltaPage> {
      const head = reports.length;
      const through = Math.min(head, after + limit);
      return Promise.resolve({ head, through, acknowledged: after, deltas: reports.slice(after, through) });
    },
    ack({ through }: TapAckRequest): Promise<{ readonly acknowledged: number }> {
      return Promise.resolve({ acknowledged: through });
    },
  };
}

interface SharedExports {
  readonly grant: ExportGrant;
  readonly committed: string;
  readonly pending: string;
  readonly after: number;
}

async function exportBoth(path: string, source: TapDeltaSource): Promise<SharedExports> {
  using store = new SqliteSignalStore(path);
  const subscriber = new SignalSubscriber(source, store);
  for (const view of [subscription, delayed]) {
    subscriber.register(view);
    await subscriber.catchUp(view);
  }
  const page = subscriber.allocations({ ...delayed, after: 0, limit: pageLimit });
  const award = page.changes.find((change) => change.kind === "allocation");
  if (!award) {
    throw new Error("Missing shared award");
  }
  const grant = issue(award.id);
  const committed = publish(store, grant);
  const pending = publish(store, grant, span, delayed);
  store.exports.acknowledge(grant.consumer, committed, "stored");
  return { grant, committed, pending, after: page.through };
}

test("a dispute withdraws pending and committed exports across views and reopen", async () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-export.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing temporary directory");
  }
  const path = `${directory}/shared.sqlite`;
  const reports = [evidence(1, "first", "valid")];
  const source = feed(reports);
  try {
    const { grant, committed, pending, after } = await exportBoth(path, source);
    reports.push({ ...evidence(2, "first", "error"), causality: [] });
    {
      using store = new SqliteSignalStore(path);
      await new SignalSubscriber(source, store).catchUp(address);
      expect(store.cursor(delayed)).toBe(1);
      expect(() => store.exports.acknowledge(grant.consumer, pending, "late")).toThrow();
      expect(store.exports.withdrawals(grant.consumer)).toHaveLength(2);
    }
    using reopened = new SqliteSignalStore(path);
    const outbox = reopened.exports;
    const { consumer, allocation } = grant;
    expect(outbox.withdrawals(consumer)).toEqual(
      [committed, pending].toSorted().map((delivery) => ({ delivery, allocation })),
    );
    expect(outbox.publish(delayed, { ...grant, consumer: "fresh" }, span)).toEqual({
      status: "excluded",
      reason: "inactive-allocation",
    });
    expect(() => outbox.acknowledge(consumer, pending, "late")).toThrow();
    expect(() => outbox.offline(consumer, committed, "other", { pass: 1 })).toThrow();
    const subscriber = new SignalSubscriber(source, reopened);
    const query = { ...delayed, after, limit: pageLimit };
    const { changes, through } = subscriber.allocations(query);
    expect(changes).toMatchObject([
      { kind: "allocation", sign: -1, id: allocation },
      { kind: "label", sign: -1 },
      { kind: "exclusion", sign: 1, reason: "disputed" },
    ]);
    outbox.acknowledgeWithdrawal(consumer, pending, "removed");
    await subscriber.catchUp(delayed);
    expect(subscriber.allocations({ ...query, after: through }).changes).toEqual([]);
    expect(outbox.withdrawals(consumer)).toEqual([{ delivery: committed, allocation }]);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});

test("restart recovers the original delivery; offline relabeling cannot publish or claim a new use", () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-export.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing temporary directory");
  }
  const path = `${directory}/consumer.sqlite`;
  try {
    let delivery: string;
    let grant: ExportGrant;
    {
      using store = new SqliteSignalStore(path);
      const [first, second] = allocations(store);
      grant = issue(first);
      expect(store.exports.publish(address, { ...grant, revoked: true }, span)).toMatchObject({
        status: "excluded",
      });
      delivery = publish(store, grant);
      const otherGrant = {
        ...issue(second),
        subject: "second",
        operation: "second",
        reference: "native-2",
      };
      expect(store.exports.publish(address, otherGrant, span)).toMatchObject({ status: "excluded" });
      expect(store.exports.publish(address, { ...issue(second), revoked: true }, span)).toMatchObject({
        status: "excluded",
      });
      const other = publish(store, otherGrant, { ...span, ...otherGrant });
      store.exports.acknowledge(grant.consumer, other, "second-committed");
    }
    using reopened = new SqliteSignalStore(path);
    expect(publish(reopened, grant)).toBe(delivery);
    const outbox = reopened.exports;
    expect(() => outbox.acknowledge("unrelated", delivery, "foreign")).toThrow();
    outbox.acknowledge(grant.consumer, delivery, "original");
    outbox.acknowledge(grant.consumer, delivery, "original");
    expect(() => outbox.acknowledge(grant.consumer, delivery, "other")).toThrow();
    expect(outbox.publish(address, grant, span)).toEqual({
      status: "acknowledged",
      delivery,
      receipt: "original",
    });
    const replay = outbox.offline(grant.consumer, delivery, "alternate@2", { pass: 0 });
    expect(replay).toMatchObject({ purpose: "offline", value: 0, source: delivery });
    expect(replay.id).not.toBe(delivery);
    expect(outbox.offline(grant.consumer, delivery, "alternate@2", { pass: 0 })).toEqual(replay);
    expect(outbox.publish(address, { ...grant, allocation: replay.id }, span)).toMatchObject({
      status: "excluded",
    });
    expect(() => reopened.consumption.confirm(replay.id, { operation: replay.id, receipt: "new" })).toThrow();
    correctFirst(reopened);
    expect(outbox.withdrawals("unrelated")).toEqual([]);
    expect(outbox.withdrawals(grant.consumer)).toEqual([{ delivery, allocation: grant.allocation }]);
    expect(outbox.publish(address, grant, span)).toMatchObject({ status: "excluded" });
    expect(() => outbox.offline(grant.consumer, delivery, "new", { pass: 1 })).toThrow();
    outbox.acknowledgeWithdrawal(grant.consumer, delivery, "removed");
    expect(outbox.withdrawals(grant.consumer)).toEqual([]);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});

const experience = {
  producer: "native-reader", batch: "training", slot: "first", attempt: "attempt-1", kind: "turn", turn: "reply",
} as const;

function training(store: SqliteSignalStore) {
  const [allocation] = allocations(store);
  const grant = { ...issue(allocation), sample: experience };
  const publication = publish(store, grant, { ...span, sample: experience });
  const { consumer, sample } = grant;
  const schedule = {
    learner: "lineage", recipe: "recipe", uses: ["first", "second"], consumer, sample, publication,
  };
  const [initial, reuse] = store.consumption.plan(schedule);
  if (!(initial && reuse)) {
    throw new Error("Expected planned training uses");
  }
  const claim = { consumer, sample, publication, snapshot: "latest", purpose: "train", split: "train" };
  return { initial, reuse, grant, claim };
}

test("a scheduled credit needs its exact acknowledged publication and is fenced by withdrawal", () => {
  using store = new SqliteSignalStore(":memory:");
  const { initial, reuse, grant, claim } = training(store);
  const { consumer, publication } = claim;
  expect(() => store.consumption.claim(initial.operation, claim)).toThrow();
  store.exports.acknowledge(consumer, publication, "received");
  expect(store.exports.publish(address, grant, span)).toEqual({
    status: "excluded", reason: "unverified-native-sample",
  });
  const foreign = { ...experience, slot: "other" };
  expect(() => publish(store, { ...grant, sample: foreign }, { ...span, sample: foreign })).toThrow("changed training");
  store.register(delayed);
  store.ingestPage(delayed, { through: 1, head: 1, acknowledged: 0, deltas: [evidence(1, "first", "valid")] });
  const alias = publish(store, grant, { ...span, sample: experience }, delayed);
  store.exports.acknowledge(consumer, alias, "alias");
  expect(() => store.consumption.claim(initial.operation, { ...claim, publication: alias })).toThrow();
  expect(store.consumption.claim(initial.operation, claim).status).toBe("dispatch");
  correctFirst(store);
  expect(() => store.consumption.claim(reuse.operation, claim)).toThrow();
  expect(() => store.consumption.claim(reuse.operation, { ...claim, publication: alias })).toThrow();
  // Correction cannot undo a previously dispatched update. Reconciliation is still legal.
  const proof = { operation: initial.operation, receipt: "applied-before-withdrawal" };
  expect(store.consumption.confirm(initial.operation, proof)).toEqual({ status: "confirmed", ...proof });
});

test("revocation and feed gaps invalidate pending training uses without modifying the verdict", () => {
  using store = new SqliteSignalStore(":memory:");
  const { initial, grant, claim } = training(store);
  store.exports.acknowledge(claim.consumer, claim.publication, "received");
  expect(store.exports.publish(address, { ...grant, revoked: true }, span)).toMatchObject({ reason: "revoked" });
  expect(() => store.consumption.claim(initial.operation, claim)).toThrow();
  expect(store.exports.withdrawals(claim.consumer)).toContainEqual({
    delivery: claim.publication, allocation: grant.allocation,
  });

  using gapped = new SqliteSignalStore(":memory:");
  const next = training(gapped);
  gapped.exports.acknowledge(next.claim.consumer, next.claim.publication, "received");
  gapped.ingestPage(address, {
    through: 4, head: 4, acknowledged: 2, gap: { from: 3, through: 4 }, deltas: [],
  });
  expect(() => gapped.consumption.claim(next.initial.operation, next.claim)).toThrow();
  expect(gapped.exports.withdrawals(next.claim.consumer)).toContainEqual({
    delivery: next.claim.publication, allocation: next.grant.allocation,
  });
});
