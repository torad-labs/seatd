import { expect, test } from "bun:test";
import { parseSignalSubscription } from "./signal-rules.policy.ts";
import { MemorySignalStore } from "./signal-store.memory.ts";
import { SignalSubscriber } from "./signal-subscriber.service.ts";
import type {
  AnnotationTapDelta,
  ReactionTapDelta,
  ScalarMap,
  SignalRule,
  TapAckRequest,
  TapDelta,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "./signals.types.ts";

class InMemoryTapFeed implements TapDeltaSource {
  private readonly stream: TapDelta[] = [];
  private acked = 0;
  private ackError: Error | undefined;
  private retentionLimit: number | undefined;

  push(delta: TapDelta): void {
    this.stream.push(delta);
  }

  setRetention(retention: number): void {
    this.retentionLimit = retention;
  }

  failAck(error?: Error): void {
    this.ackError = error;
  }

  get lastAcknowledged(): number {
    return this.acked;
  }

  deltas(request: TapDeltaRequest): Promise<TapDeltaPage> {
    const head = this.stream.at(-1)?.cursor ?? 0;
    let minCursor = 0;
    if (this.retentionLimit !== undefined) {
      minCursor = Math.max(0, head - this.retentionLimit);
    }
    const start = Math.max(request.after, minCursor);
    const through = Math.min(head, start + request.limit);
    const deltas = this.stream.filter((delta) => delta.cursor > start && delta.cursor <= through);
    return Promise.resolve({
      acknowledged: this.acked,
      head,
      through,
      ...(start > request.after && { gap: { from: request.after + 1, through: start } }),
      deltas,
    });
  }

  ack(request: TapAckRequest): Promise<{ readonly acknowledged: number }> {
    if (this.ackError !== undefined) {
      return Promise.reject(this.ackError);
    }
    if (request.through < this.acked) {
      return Promise.reject(new Error("Invalid observation range"));
    }
    this.acked = request.through;
    return Promise.resolve({ acknowledged: this.acked });
  }
}

const RUN = "catalog";
const OP = "op-inspect-1";
const CURSOR_THREE = 3;
const CURSOR_FOUR = 4;
const CURSOR_FIVE = 5;
const CURSOR_SIX = 6;
const CURSOR_SEVEN = 7;
const decision = { kind: "assignment", role: "clerk", checkpoint: "r1" };
const recipient = { id: "d1", actor: "station", role: "clerk", checkpoint: "r1" };
const recipientFields: ScalarMap = {
  "annotation.fields.id": recipient.id,
  "annotation.fields.actor": recipient.actor,
  "annotation.fields.role": recipient.role,
  "annotation.fields.checkpoint": recipient.checkpoint,
};
const baseFields: readonly string[] = [
  "input.kind",
  "action",
  "operation",
  "receipt.outcome",
  "receipt.version",
  "receipt.application",
  "annotation.fields.present",
  "annotation.fields.id",
  "annotation.fields.actor",
  "annotation.fields.role",
  "annotation.fields.checkpoint",
];
const coverageRule: SignalRule = {
  id: "coverage",
  action: "inspect",
  source: "annotation",
  kind: "stock",
  field: "annotation.fields.present",
  values: [
    { when: true, label: "available", value: 1 },
    { when: false, label: "empty", value: 0 },
  ],
  units: "items",
  decision,
  required: true,
};

function receiptDelta(cursor: number, seq: number): ReactionTapDelta {
  return {
    source: "reaction",
    cursor,
    seq,
    sign: 1,
    fields: {
      "input.kind": "receipt",
      action: "inspect",
      operation: OP,
      "receipt.outcome": "check.passed",
      "receipt.version": 1,
      "receipt.application": "app:lot-1",
    },
  };
}

function annotationDelta(
  cursor: number,
  options: {
    readonly kind: string;
    readonly key?: string;
    readonly version?: number;
    readonly sign?: 1 | -1;
    readonly status?: "accepted" | "disputed";
    readonly fields: ScalarMap;
  },
): AnnotationTapDelta {
  return {
    source: "annotation",
    cursor,
    sign: options.sign ?? 1,
    status: options.status ?? "accepted",
    key: options.key ?? "lot",
    version: options.version ?? 1,
    operation: OP,
    kind: options.kind,
    fields: options.fields,
  };
}

test("delayed evidence joins by exact subject and version, and retracts cleanly on contradiction", async () => {
  const feed = new InMemoryTapFeed();
  const subscriber = new SignalSubscriber(feed, new MemorySignalStore());
  const address = { run: RUN, subscriber: "counts", revision: 1 };
  subscriber.register(
    parseSignalSubscription({ ...address, fields: baseFields, retention: 128, signals: [coverageRule] }),
  );
  feed.push(receiptDelta(1, 1));
  await subscriber.catchUp(address);
  const missing = subscriber.allocations({ ...address, after: 0, limit: 32 });
  expect(missing.isReady).toBe(false);
  expect(missing.gaps).toEqual([{ rule: "coverage", operation: OP, reason: "missing-allocation" }]);

  feed.push(annotationDelta(2, { kind: "stock", fields: { "annotation.fields.present": false } }));
  feed.push(annotationDelta(CURSOR_THREE, { kind: "assignment", key: "other", fields: recipientFields }));
  feed.push(annotationDelta(CURSOR_FOUR, { kind: "assignment", version: 2, fields: recipientFields }));
  await subscriber.catchUp(address);
  const pending = subscriber.allocations({ ...address, after: missing.through, limit: 32 });
  expect(pending.isReady).toBe(false);
  expect(pending.changes).toMatchObject([
    { sign: 1, kind: "label", label: "empty" },
    { sign: 1, kind: "exclusion", reason: "missing-decision" },
  ]);

  feed.push(annotationDelta(CURSOR_FIVE, { kind: "assignment", fields: recipientFields }));
  await subscriber.catchUp(address);
  const awarded = subscriber.allocations({ ...address, after: pending.through, limit: 32 });
  expect(awarded.isReady).toBe(true);
  expect(awarded.gaps).toEqual([]);
  expect(awarded.changes).toMatchObject([
    { sign: -1, kind: "exclusion", reason: "missing-decision" },
    { sign: 1, kind: "allocation", operation: OP, recipient, value: 0, units: "items" },
  ]);

  feed.push(
    annotationDelta(CURSOR_SIX, {
      kind: "stock",
      sign: -1,
      status: "accepted",
      fields: { "annotation.fields.present": false },
    }),
  );
  feed.push(annotationDelta(CURSOR_SEVEN, { kind: "stock", sign: 1, status: "disputed", fields: {} }));
  await subscriber.catchUp(address);
  const retracted = subscriber.allocations({ ...address, after: awarded.through, limit: 32 });
  expect(retracted.isReady).toBe(false);
  expect(retracted.gaps).toContainEqual({ reason: "disputed" });
  expect(retracted.changes).toMatchObject([
    { sign: -1, kind: "allocation", recipient, value: 0 },
    { sign: -1, kind: "label", label: "empty" },
    { sign: 1, kind: "exclusion", reason: "disputed" },
  ]);
  expect(feed.lastAcknowledged).toBe(CURSOR_SEVEN);
});

test("independent readers share award identity and conflicting channel redefinition is rejected", async () => {
  const feed = new InMemoryTapFeed();
  const subscriber = new SignalSubscriber(feed, new MemorySignalStore());
  const firstAddress = { run: RUN, subscriber: "counts", revision: 1 };
  const secondAddress = { run: RUN, subscriber: "another", revision: 1 };
  subscriber.register(
    parseSignalSubscription({ ...firstAddress, fields: baseFields, retention: 64, signals: [coverageRule] }),
  );
  expect(() =>
    subscriber.register(
      parseSignalSubscription({
        run: RUN,
        subscriber: "counts",
        revision: 2,
        fields: baseFields,
        retention: 64,
        signals: [{ ...coverageRule, values: [{ when: true, label: "available", value: 9 }] }],
      }),
    ),
  ).toThrow("Conflicting signal channel");
  subscriber.register(
    parseSignalSubscription({ ...secondAddress, fields: baseFields, retention: 64, signals: [coverageRule] }),
  );
  feed.push(receiptDelta(1, 1));
  feed.push(annotationDelta(2, { kind: "assignment", fields: recipientFields }));
  feed.push(annotationDelta(CURSOR_THREE, { kind: "stock", fields: { "annotation.fields.present": true } }));
  await subscriber.catchUp(firstAddress);
  await subscriber.catchUp(secondAddress);
  expect(subscriber.allocations({ ...secondAddress, after: 0, limit: 32 }).changes).toEqual(
    subscriber.allocations({ ...firstAddress, after: 0, limit: 32 }).changes,
  );
});

test("feed gap forces abstention and ack failure recovers idempotently without double counting", async () => {
  const feed = new InMemoryTapFeed();
  const store = new MemorySignalStore();
  const subscriber = new SignalSubscriber(feed, store, { pageLimit: 2 });
  const address = { run: RUN, subscriber: "counts", revision: 1 };
  subscriber.register(
    parseSignalSubscription({ ...address, fields: baseFields, retention: 64, signals: [coverageRule] }),
  );
  feed.push(receiptDelta(1, 1));
  feed.push(annotationDelta(2, { kind: "stock", fields: { "annotation.fields.present": true } }));
  feed.failAck(new Error("Simulated ack outage"));
  await expect(subscriber.syncOnce(address)).rejects.toThrow("Simulated ack outage");
  expect(store.cursor(address)).toBe(2);
  expect(store.acknowledged(address)).toBe(0);

  feed.failAck(undefined);
  await subscriber.syncOnce(address);
  expect(store.acknowledged(address)).toBe(2);
  expect(subscriber.allocations({ ...address, after: 0, limit: 32 }).changes).toHaveLength(2);

  const gappedAddress = { run: RUN, subscriber: "lagging", revision: 1 };
  subscriber.register(
    parseSignalSubscription({ ...gappedAddress, fields: baseFields, retention: 64, signals: [coverageRule] }),
  );
  feed.push(annotationDelta(CURSOR_THREE, { kind: "assignment", fields: recipientFields }));
  feed.setRetention(1);
  const synced = await subscriber.catchUp(gappedAddress);
  expect(synced.hasGap).toBe(true);
  const gappedPage = subscriber.allocations({ ...gappedAddress, after: 0, limit: 32 });
  expect(gappedPage.isReady).toBe(false);
  expect(gappedPage.gaps).toContainEqual({ reason: "feed-gap", from: 1, through: 2 });
});

test("a fresh store catches up from zero below the position its grant already acknowledged", async () => {
  const feed = new InMemoryTapFeed();
  const address = { run: RUN, subscriber: "counts", revision: 1 };
  const grant = parseSignalSubscription({
    ...address,
    fields: baseFields,
    retention: 64,
    signals: [coverageRule],
  });
  feed.push(receiptDelta(1, 1));
  feed.push(annotationDelta(2, { kind: "assignment", fields: recipientFields }));
  feed.push(annotationDelta(CURSOR_THREE, { kind: "stock", fields: { "annotation.fields.present": true } }));
  const former = new SignalSubscriber(feed, new MemorySignalStore());
  former.register(grant);
  await former.catchUp(address);

  const store = new MemorySignalStore();
  const reopened = new SignalSubscriber(feed, store, { pageLimit: 1 });
  reopened.register(grant);
  expect(await reopened.syncOnce(address)).toMatchObject({ through: 1, acknowledged: 1 });
  expect(feed.lastAcknowledged).toBe(CURSOR_THREE);
  feed.push(
    annotationDelta(CURSOR_FOUR, {
      kind: "stock",
      version: 2,
      fields: { "annotation.fields.present": true },
    }),
  );
  await reopened.catchUp(address);
  expect(store.acknowledged(address)).toBe(CURSOR_FOUR);
  expect(feed.lastAcknowledged).toBe(CURSOR_FOUR);
});
