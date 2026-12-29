import { expect, test } from "bun:test";
import {
  type Batch,
  type CheckObjective,
  compileReactions,
  type Subscription,
  verifyBatch,
} from "./reactions.policy.ts";

const rules: Subscription[] = [
  { id: "open", when: "program.started", intent: "scan" },
  { id: "accept", when: "check.passed", intent: "success" },
  { id: "reject", when: "check.failed", intent: "failure" },
  { id: "unsure", when: "check.unknown", intent: "uncertain" },
  { id: "late", when: "check.expired", intent: "expired" },
];
const objective: CheckObjective = {
  action: "scan",
  timeoutMs: 100,
  criterion: { fields: ["legible"], limit: 2 },
  requires: [{ id: "image", producer: "archive", generation: 1, after: [] }],
  duties: [{ id: "close", action: "seal", after: [] }],
  endpoint: {
    template: { id: "reader", cwd: "/scans", workspace: "isolated", argv: ["scan"], adapter: "paper" },
    catalog: { adapter: "paper", revision: "r1" },
    actions: ["scan", "seal"],
    cleanupMs: 10,
  },
};
const plan = compileReactions("library", rules, { objective });
const service = { id: "catalog", revision: "2026-04", capacity: 2, queue: 1 };
const batch: Batch = {
  version: 1,
  capacity: 3,
  maxActions: 9,
  slots: [
    { id: "cover", subject: "folio" },
    { id: "page", subject: "folio" },
    { id: "index", subject: "appendix" },
  ],
};

test("slotId identity is independent of subject; admission pins the ordered worklist and service", () => {
  const input = { ...batch, slots: [...batch.slots], service: { ...service } };
  const pinned = verifyBatch(plan, input);
  input.slots.reverse();
  input.service.revision = "changed";
  expect(pinned).toEqual({ ...batch, service });
  expect(verifyBatch(plan, JSON.parse(JSON.stringify(pinned)))).toEqual(pinned);
  expect(verifyBatch(plan, batch)).toEqual(batch);
});

test("reject duplicate scopes, authority overrides and malformed or unbounded batches", () => {
  const slotId = { id: "spine", subject: "blue" };
  for (const patch of [
    { version: 2 },
    { slots: [] },
    { slots: [slotId, { ...slotId, subject: "green" }] },
    { slots: [{ ...slotId, id: "bad/id" }] },
    { slots: [{ ...slotId, scope: "root" }] },
    { slots: [{ ...slotId, subject: null }] },
    { endpoint: objective.endpoint },
    { capacity: 0 },
    { capacity: 1.5 },
    { capacity: Number.POSITIVE_INFINITY },
    { maxActions: Number.MAX_SAFE_INTEGER + 1 },
    { maxActions: 8 },
  ]) {
    expect(() => verifyBatch(plan, { ...batch, ...patch })).toThrow();
  }
  const legacy = compileReactions("offline", rules, { objective: { action: "scan", timeoutMs: 1 } });
  expect(() => verifyBatch(legacy, batch)).toThrow("version 2");
});

test("only a bounded service is bound, and a batch may ask for more than it takes at once", () => {
  for (const patch of [
    { id: "" },
    { revision: " " },
    { capacity: 0 },
    { queue: -1 },
    { queue: Number.MAX_SAFE_INTEGER },
    { queue: undefined },
    { owner: true },
  ]) {
    expect(() => verifyBatch(plan, { ...batch, service: { ...service, ...patch } })).toThrow();
  }
  // Three slots for a service of two places that takes none more: the rest wait in the stored batch.
  const full = { ...service, queue: 0 };
  expect(verifyBatch(plan, { ...batch, capacity: 1, service: full })).toMatchObject({
    slots: batch.slots,
    service: full,
  });
});
