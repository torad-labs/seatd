import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { compileReactions } from "@seatd/workflow/reactions";
import type { Allocations } from "./allocations.sqlite.ts";
import { reactions } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const objective = { action: "inspect", timeoutMs: 100 };
const plan = compileReactions(
  "inventory",
  [
    { id: "begin", when: "program.started", intent: "inspect" },
    { id: "accept", when: "check.passed", intent: "success" },
    { id: "reject", when: "check.failed", intent: "failure" },
    { id: "lost", when: "check.unknown", intent: "uncertain" },
    { id: "late", when: "check.expired", intent: "expired" },
  ],
  { objective },
);
const id = "catalog";
const decision = { kind: "assignment", role: "clerk", checkpoint: "r1" };
const recipient = { id: "d1", actor: "station", role: "clerk", checkpoint: "r1" };
const signal: JsonObject = {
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
const profile: JsonObject & { id: string } = {
  id: "counts",
  revision: 1,
  reader: "auditor",
  fields: [
    "operation",
    "annotation.fields.present",
    "annotation.fields.id",
    "annotation.fields.actor",
    "annotation.fields.role",
    "annotation.fields.checkpoint",
    "receipt.outcome",
  ],
  retention: 128,
  signals: [signal],
};
const { id: subscriber }: typeof profile = profile;
const read: JsonObject = { action: "allocations", id, subscriber, revision: 1, after: 0, limit: 32 };
const subscribe: JsonObject = { action: "subscribe", id, profile };
function start(store: WorkflowStore, application = "lot"): string {
  const journal = reactions(store);
  const binding = { launch: id, realm: { run: id, id, revision: 1 }, child: id, generation: 1 };
  journal.admit(
    { principal: "host", launchKey: id, binding, input: "private", version: 1, plan, objective },
    0,
  );
  const request = journal.commit(id, 0, { input: { kind: "reduce" }, at: 1 })?.request;
  if (!request) {
    throw new Error("Missing inspection request");
  }
  journal.commit(id, 1, { input: { kind: "dispatch", binding }, at: 2 });
  const receipt = { request, application, outcome: "check.passed" };
  journal.commit(id, 2, { input: { kind: "receipt", receipt }, at: 3 });
  return request.operation;
}

function note(
  operation: string,
  kind: string,
  fields: JsonObject,
  { key = "lot", version = 1 } = {},
): JsonObject {
  return { action: "annotate", id, record: { key, version, operation, kind, fields } };
}
type Page = ReturnType<Allocations["page"]>;
function page(taps: Taps, options: JsonObject = {}): Page {
  const result = taps.submit({ ...read, ...options }, "auditor");
  return JSON.parse(JSON.stringify(result));
}

test("only the granted decision for this exact application can turn a zero label into credit", () => {
  using store = new WorkflowStore(":memory:");
  const operation = start(store);
  const taps = new Taps(store);
  const original = reactions(store).history(id);
  taps.submit(subscribe, "host");
  expect(page(taps)).toMatchObject({ ready: false, changes: [] });
  taps.submit(note(operation, "stock", { present: false, detail: "private" }), "host");
  taps.submit(note(operation, "assignment", recipient, { key: "other" }), "host");
  taps.submit(note(operation, "assignment", recipient, { version: 2 }), "host");
  const pending = page(taps);
  expect(pending).toMatchObject({
    ready: false,
    changes: [
      { sign: 1, kind: "label", label: "empty" },
      { sign: 1, kind: "exclusion", reason: "missing-decision" },
    ],
  });
  expect(JSON.stringify(pending)).not.toContain("private");
  taps.submit(note(operation, "assignment", recipient), "host");
  taps.submit(note(operation, "assignment", recipient), "host");
  const result = page(taps, { after: pending.through });
  expect(result).toMatchObject({
    ready: true,
    gaps: [],
    changes: [
      { sign: -1, kind: "exclusion" },
      { sign: 1, kind: "allocation", operation, recipient, value: 0, units: "items" },
    ],
  });
  expect(page(taps, { after: result.through }).changes).toEqual([]);
  expect(reactions(store).history(id)).toEqual(original);
});

test("independent readers share one award identity and cannot rescore the same channel", () => {
  using store = new WorkflowStore(":memory:");
  const operation = start(store);
  const taps = new Taps(store);
  taps.submit(subscribe, "host");
  taps.submit(note(operation, "assignment", recipient), "host");
  taps.submit(note(operation, "stock", { present: true }), "host");
  const changed = { ...signal, values: [{ when: true, label: "available", value: 9 }] };
  const conflict = { ...subscribe, profile: { ...profile, revision: 2, signals: [changed] } };
  expect(() => taps.submit(conflict, "host")).toThrow("Conflicting signal");
  expect(() => page(taps, { revision: 2 })).toThrow();
  const first = page(taps, { limit: 1 });
  expect(first).toMatchObject({ through: 1, head: 2, changes: [{ kind: "label" }] });
  const next = page(taps, { after: first.through });
  expect(next).toMatchObject({ changes: [{ kind: "allocation", value: 1 }] });
  const other = { ...profile, id: "another" };
  taps.submit({ ...subscribe, profile: other }, "host");
  expect(page(taps, { subscriber: other.id }).changes).toEqual([...first.changes, ...next.changes]);
});

test("disputed evidence retracts both label and award once across reopening", () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-allocations.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing allocation directory");
  }
  const path = `${directory}/workflows.sqlite`;
  try {
    let operation: string;
    let first: Page;
    {
      using store = new WorkflowStore(path);
      operation = start(store);
      const taps = new Taps(store);
      taps.submit(subscribe, "host");
      taps.submit(note(operation, "assignment", recipient), "host");
      taps.submit(note(operation, "stock", { present: true }), "host");
      first = page(taps);
      expect(first.ready).toBe(true);
      taps.submit(note(operation, "stock", { present: false }), "host");
    }
    using reopened = new WorkflowStore(path);
    const taps = new Taps(reopened);
    const corrected = page(taps, { after: first.through });
    expect(corrected).toMatchObject({
      ready: false,
      changes: [
        { sign: -1, kind: "allocation", recipient, value: 1 },
        { sign: -1, kind: "label", label: "available" },
        { sign: 1, kind: "exclusion", reason: "disputed" },
      ],
    });
    taps.submit(note(operation, "stock", { present: true }), "host");
    expect(page(taps, { after: first.through })).toEqual(corrected);
    expect(page(taps, { after: corrected.through }).changes).toEqual([]);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});

test("a receipt remains labelled when its recipient is disputed or not eligible", () => {
  using store = new WorkflowStore(":memory:");
  const application = "lot/17";
  const operation = start(store, application);
  const key = `app:${Bun.CryptoHasher.hash("sha256", JSON.stringify(application), "hex")}`;
  const taps = new Taps(store);
  const receipt = {
    id: "done",
    action: "inspect",
    source: "receipt",
    field: "receipt.outcome",
    values: [{ when: "check.passed", label: "done", value: -1 }],
    decision,
    units: "cost",
    required: true,
  };
  taps.submit({ ...subscribe, profile: { ...profile, signals: [receipt] } }, "host");
  taps.submit(note(operation, "assignment", { ...recipient, checkpoint: "r2" }, { key }), "host");
  const first = page(taps);
  expect(first).toMatchObject({
    ready: false,
    changes: [{ kind: "label" }, { kind: "exclusion", reason: "ineligible-decision" }],
  });
  taps.submit(note(operation, "assignment", recipient, { key }), "host");
  expect(page(taps, { after: first.through })).toMatchObject({
    ready: false,
    changes: [
      { sign: -1, kind: "exclusion", reason: "ineligible-decision" },
      { sign: 1, kind: "exclusion", reason: "disputed" },
    ],
  });
});

test("a lagging projection catches up without crediting already disputed reports", () => {
  using store = new WorkflowStore(":memory:");
  const operation = start(store);
  const taps = new Taps(store);
  taps.submit(subscribe, "host");
  const backlog = 64;
  for (let index = 0; index < backlog; index += 1) {
    taps.submit(note(operation, "unrelated", { count: index }, { key: String(index) }), "host");
  }
  taps.submit(note(operation, "stock", { present: true }), "host");
  taps.submit(note(operation, "assignment", recipient), "host");
  taps.submit(note(operation, "stock", { present: false }), "host");
  const delayed = page(taps);
  expect(delayed.changes).toEqual([]);
  expect(delayed.gaps).toContainEqual({ reason: "catching-up" });
  expect(page(taps)).toMatchObject({
    ready: false,
    changes: [{ sign: 1, kind: "exclusion", reason: "disputed" }],
  });
});

test("a corrected decision withdraws only its award and leaves the label intact", () => {
  using store = new WorkflowStore(":memory:");
  const operation = start(store);
  const taps = new Taps(store);
  taps.submit(subscribe, "host");
  taps.submit(note(operation, "stock", { present: true }), "host");
  taps.submit(note(operation, "assignment", recipient), "host");
  const first = page(taps);
  expect(first.ready).toBe(true);
  taps.submit(note(operation, "assignment", { ...recipient, role: "observer" }), "host");
  const last = page(taps, { after: first.through });
  expect(last).toMatchObject({
    ready: false,
    changes: [
      { sign: -1, kind: "allocation", recipient, value: 1 },
      { sign: 1, kind: "exclusion", reason: "disputed" },
    ],
  });
  expect(() => page(taps, { after: last.through + 1 })).toThrow();
  expect(() => taps.submit(read, "visitor")).toThrow();
  taps.submit({ ...read, action: "revoke" }, "host");
  expect(() => page(taps)).toThrow();
});

test("a mapping without a decision remains a label even if an assignment exists", () => {
  using store = new WorkflowStore(":memory:");
  const operation = start(store);
  const taps = new Taps(store);
  const { decision: _decision, required: _required, ...label } = signal;
  taps.submit(subscribe, "host");
  const fields = ["annotation.fields.present"];
  const narrow: JsonObject = { ...profile, revision: 2, fields, signals: [{ ...label, id: "availability" }] };
  taps.submit({ ...subscribe, profile: narrow }, "host");
  taps.submit(note(operation, "assignment", recipient), "host");
  taps.submit(note(operation, "stock", { present: false }), "host");
  expect(page(taps).ready).toBe(true);
  expect(page(taps, { revision: 2 })).toMatchObject({
    head: 1,
    changes: [{ kind: "label", label: "empty" }],
  });
});

test("unsupported optional fields report a gap without manufacturing a negative outcome", () => {
  using store = new WorkflowStore(":memory:");
  const operation = start(store);
  const taps = new Taps(store);
  const field = "receipt.fields.quality";
  const quality = {
    id: "coverage",
    action: "inspect",
    source: "receipt",
    field,
    units: "marks",
    values: [{ when: false, label: "absent" }],
  };
  taps.submit({ ...subscribe, profile: { ...profile, fields: [field], signals: [quality] } }, "host");
  const result = page(taps);
  const opaque = Bun.CryptoHasher.hash("sha256", operation, "hex");
  expect(result.changes[0]?.operation).toBe(opaque);
  expect(result).toMatchObject({
    ready: true,
    gaps: [{ operation: opaque, reason: "unsupported-evidence" }],
    changes: [{ kind: "exclusion", reason: "unsupported-evidence" }],
  });
});
