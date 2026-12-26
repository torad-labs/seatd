import { expect, test } from "bun:test";
import { parseSignalSubscription } from "./signal-rules.policy.ts";
import { SqliteSignalStore } from "./signal-store.sqlite.ts";
import type {
  AnnotationTapDelta,
  ReactionTapDelta,
  ScalarMap,
  SignalRule,
  TapDeltaPage,
} from "./signals.types.ts";

const RUN = "catalog";
const OP = "op-inspect-1";
const CURSOR_THREE = 3;
const CURSOR_FOUR = 4;
const CURSOR_FIVE = 5;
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
      "receipt.application": `app:${Bun.CryptoHasher.hash("sha256", JSON.stringify("lot/17"), "hex")}`,
    },
  };
}

function annotationDelta(
  cursor: number,
  options: {
    readonly kind: string;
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
    key: "lot",
    version: 1,
    operation: OP,
    kind: options.kind,
    fields: options.fields,
  };
}

function initialFeedPage(): TapDeltaPage {
  return {
    acknowledged: 0,
    head: CURSOR_THREE,
    through: CURSOR_THREE,
    deltas: [
      receiptDelta(1, 1),
      annotationDelta(2, { kind: "assignment", fields: recipientFields }),
      annotationDelta(CURSOR_THREE, { kind: "stock", fields: { "annotation.fields.present": true } }),
    ],
  };
}

function disputeFeedPage(kind: string): TapDeltaPage {
  return {
    acknowledged: CURSOR_THREE,
    head: CURSOR_FIVE,
    through: CURSOR_FIVE,
    deltas: [
      annotationDelta(CURSOR_FOUR, { kind, sign: -1, status: "accepted", fields: {} }),
      annotationDelta(CURSOR_FIVE, { kind, sign: 1, status: "disputed", fields: {} }),
    ],
  };
}

test("disputed evidence retracts both label and award once across reopening signals.sqlite", () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-signals.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing signals database directory");
  }
  const path = `${directory}/signals.sqlite`;
  const address = { run: RUN, subscriber: "counts", revision: 1 };
  const subscription = parseSignalSubscription({
    ...address,
    fields: baseFields,
    retention: 128,
    signals: [coverageRule],
  });
  try {
    let firstThrough = 0;
    {
      using store = new SqliteSignalStore(path);
      store.register(subscription);
      const feedPage = initialFeedPage();
      store.ingestPage(address, feedPage);
      store.ingestPage(address, feedPage);
      const first = store.page({ ...address, after: 0, limit: 32 });
      expect(first.isReady).toBe(true);
      expect(first.changes).toHaveLength(2);
      firstThrough = first.through;
    }
    using reopened = new SqliteSignalStore(path);
    reopened.register(subscription);
    expect(() =>
      reopened.register(
        parseSignalSubscription({
          run: RUN,
          subscriber: "counts",
          revision: 2,
          fields: baseFields,
          retention: 128,
          signals: [{ ...coverageRule, values: [{ when: true, label: "available", value: 9 }] }],
        }),
      ),
    ).toThrow("Conflicting signal channel");
    reopened.ingestPage(address, disputeFeedPage("stock"));
    const corrected = reopened.page({ ...address, after: firstThrough, limit: 32 });
    expect(corrected).toMatchObject({
      isReady: false,
      changes: [
        { sign: -1, kind: "allocation", recipient, value: 1 },
        { sign: -1, kind: "label", label: "available" },
        { sign: 1, kind: "exclusion", reason: "disputed" },
      ],
    });
    expect(reopened.page({ ...address, after: corrected.through, limit: 32 }).changes).toEqual([]);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});

test("a corrected decision withdraws only its award and leaves the label intact", () => {
  using store = new SqliteSignalStore(":memory:");
  const address = { run: RUN, subscriber: "counts", revision: 1 };
  store.register(
    parseSignalSubscription({ ...address, fields: baseFields, retention: 128, signals: [coverageRule] }),
  );
  store.ingestPage(address, initialFeedPage());
  const first = store.page({ ...address, after: 0, limit: 32 });
  expect(first.isReady).toBe(true);
  store.ingestPage(address, disputeFeedPage("assignment"));
  const last = store.page({ ...address, after: first.through, limit: 32 });
  expect(last).toMatchObject({
    isReady: false,
    changes: [
      { sign: -1, kind: "allocation", recipient, value: 1 },
      { sign: 1, kind: "exclusion", reason: "disputed" },
    ],
  });
  expect(() => store.page({ ...address, after: last.through + 1, limit: 32 })).toThrow();
});

test("unsupported optional fields report a gap with opaque operation digest when raw operation is ungranted", () => {
  using store = new SqliteSignalStore(":memory:");
  const field = "receipt.fields.quality";
  const opaque = Bun.CryptoHasher.hash("sha256", OP, "hex");
  const address = { run: RUN, subscriber: "narrow", revision: 1 };
  store.register(
    parseSignalSubscription({
      ...address,
      fields: ["input.kind", "action", "operation.digest", field],
      retention: 64,
      signals: [
        {
          id: "coverage",
          action: "inspect",
          source: "receipt",
          field,
          units: "marks",
          values: [{ when: false, label: "absent" }],
        },
      ],
    }),
  );
  store.ingestPage(address, {
    acknowledged: 0,
    head: 1,
    through: 1,
    deltas: [
      {
        source: "reaction",
        cursor: 1,
        seq: 1,
        sign: 1,
        fields: { "input.kind": "receipt", action: "inspect", "operation.digest": opaque },
      },
    ],
  });
  const result = store.page({ ...address, after: 0, limit: 32 });
  expect(result.changes[0]?.operation).toBe(opaque);
  expect(result).toMatchObject({
    isReady: true,
    gaps: [{ operation: opaque, reason: "unsupported-evidence" }],
    changes: [{ kind: "exclusion", reason: "unsupported-evidence" }],
  });
});
