import { expect, test } from "bun:test";
import type { ExportGrant, NativeSpan } from "./signal-export.policy.ts";
import { bindSignals } from "./signal-rules.policy.ts";
import { SqliteSignalStore } from "./signal-store.sqlite.ts";
import type { ReactionTapDelta } from "./signals.types.ts";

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
      "receipt.fields.servedCheckpoint": pins.checkpoint,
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

function publish(store: SqliteSignalStore, grant: ExportGrant, capture = span): string {
  const result = store.exports.publish(address, grant, capture);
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
