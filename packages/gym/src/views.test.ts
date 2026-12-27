import { expect, test } from "bun:test";
import type {
  AnnotationTapDelta,
  ReactionTapDelta,
  ScalarMap,
  TapAckRequest,
  TapDelta,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "@seatd/signals/types";
import { capture, labels, type ViewSpec, view } from "./gym.ts";
import { GymViewProjector, toSignalSubscription } from "./views.ts";

const INITIAL_DELTAS = 3;
const CURSOR_RETRACT = 4;
const CURSOR_DISPUTED = 5;

class InMemoryTapSource implements TapDeltaSource {
  private readonly stream: TapDelta[] = [];
  private acked = 0;

  push(delta: TapDelta): void {
    this.stream.push(delta);
  }

  get acknowledged(): number {
    return this.acked;
  }

  deltas(request: TapDeltaRequest): Promise<TapDeltaPage> {
    const head = this.stream.at(-1)?.cursor ?? 0;
    const through = Math.min(head, request.after + request.limit);
    const rows = this.stream.filter((entry) => entry.cursor > request.after && entry.cursor <= through);
    return Promise.resolve({ acknowledged: this.acked, head, through, deltas: rows });
  }

  ack(request: TapAckRequest): Promise<{ readonly acknowledged: number }> {
    this.acked = Math.max(this.acked, request.through);
    return Promise.resolve({ acknowledged: this.acked });
  }
}

function makeTrainingView(): ViewSpec {
  const signalRules = labels([
    {
      id: "episode-score",
      action: "step",
      source: "annotation",
      kind: "grade",
      field: "annotation.fields.verdict",
      values: [
        { when: "clean", label: "win", value: 1 },
        { when: "wrong", label: "loss", value: 0 },
      ],
      units: "episodes",
      decision: { kind: "policy", role: "student", checkpoint: "W1" },
      isRequired: true,
    },
  ]);
  return view("training-pool", {
    purpose: "training",
    subscriber: "gym-trainer",
    fields: [
      "input.kind",
      "action",
      "operation",
      "receipt.outcome",
      "receipt.version",
      "receipt.application",
      "annotation.fields.verdict",
      "annotation.fields.id",
      "annotation.fields.actor",
      "annotation.fields.role",
      "annotation.fields.checkpoint",
    ],
    rules: signalRules,
    capture: capture(["decisions", "applied-actions", "receipts"], { retention: 64 }),
    isRequired: true,
  });
}

function seedInitialDeltas(feed: InMemoryTapSource, op: string): void {
  const recipientFields: ScalarMap = {
    "annotation.fields.id": "dec-1",
    "annotation.fields.actor": "student-pipe",
    "annotation.fields.role": "student",
    "annotation.fields.checkpoint": "W1",
  };
  const receiptDelta: ReactionTapDelta = {
    source: "reaction",
    cursor: 1,
    seq: 1,
    sign: 1,
    fields: {
      "input.kind": "receipt",
      action: "step",
      operation: op,
      "receipt.outcome": "closed",
      "receipt.version": 1,
      "receipt.application": "app-1",
    },
  };
  const decisionDelta: AnnotationTapDelta = {
    source: "annotation",
    cursor: 2,
    sign: 1,
    status: "accepted",
    key: "slot-0",
    version: 1,
    operation: op,
    kind: "policy",
    fields: recipientFields,
  };
  const gradeDelta: AnnotationTapDelta = {
    source: "annotation",
    cursor: INITIAL_DELTAS,
    sign: 1,
    status: "accepted",
    key: "slot-0",
    version: 1,
    operation: op,
    kind: "grade",
    fields: { "annotation.fields.verdict": "clean" },
  };
  feed.push(receiptDelta);
  feed.push(decisionDelta);
  feed.push(gradeDelta);
}

test("Layer-2 @seatd/signals view projector computes labels, allocations, and retractions from tap deltas", async () => {
  const viewSpec = makeTrainingView();
  const sub = toSignalSubscription("school-run", viewSpec);
  expect(sub.subscriber).toBe("gym-trainer");
  expect(sub.signals.length).toBe(1);

  const feed = new InMemoryTapSource();
  const projector = new GymViewProjector(feed, viewSpec, { run: "school-run" });
  const op = "op-slot-0";
  seedInitialDeltas(feed, op);

  const synced = await projector.catchUp();
  expect(synced.fetched).toBe(INITIAL_DELTAS);
  expect(feed.acknowledged).toBe(INITIAL_DELTAS);

  const firstView = projector.snapshot();
  expect(firstView.isReady).toBe(true);
  expect(firstView.labels.some((row) => row.label === "win" && row.sign === 1)).toBe(true);
  expect(
    firstView.allocations.some(
      (row) => row.label === "win" && row.value === 1 && row.recipient.checkpoint === "W1" && row.sign === 1,
    ),
  ).toBe(true);

  // Contradicting annotation withdraws the allocation (-1 delta) and marks disputed without touching workflows.sqlite.
  feed.push({
    source: "annotation",
    cursor: CURSOR_RETRACT,
    sign: -1,
    status: "accepted",
    key: "slot-0",
    version: 1,
    operation: op,
    kind: "grade",
    fields: { "annotation.fields.verdict": "clean" },
  });
  feed.push({
    source: "annotation",
    cursor: CURSOR_DISPUTED,
    sign: 1,
    status: "disputed",
    key: "slot-0",
    version: 1,
    operation: op,
    kind: "grade",
    fields: {},
  });
  await projector.catchUp();
  const afterDispute = projector.snapshot({ after: firstView.through });
  expect(afterDispute.isReady).toBe(false);
  expect(afterDispute.allocations.some((row) => row.sign === -1)).toBe(true);
  expect(afterDispute.exclusions.some((row) => row.reason === "disputed")).toBe(true);
});

test("a view preserves the binding credit policy and cannot infer lineage without its field grant", () => {
  const rules = labels([
    {
      on: "check.finished",
      issuer: "checker",
      suite: "suite@1",
      translate: { OK: "pass", ERROR: "fail" },
      label: "result@1",
      values: { pass: 1, fail: 0 },
      credit: { via: "operation.decision", role: "author", policy: "isolated@1" },
    },
  ]);
  const fields = ["input.kind", "operation", "action", "issuer", "suite", "code", "subject", "version", "split"];
  const approved = view("results", {
    subscriber: "scores",
    purpose: "training",
    capture: capture(["decisions", "receipts"]),
    fields: [...fields, "operation.decision"],
    rules,
  });
  expect(toSignalSubscription("sample", approved).signals[0]?.profile).toEqual(rules[0]);
  expect(() => toSignalSubscription("sample", { ...approved, fields })).toThrow();
});
