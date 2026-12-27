import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { on, program } from "@seatd/program/program";
import { compileProgram, compileReactions } from "@seatd/program/reactions";
import { reactions } from "./reactions.sqlite.ts";
import type { TapProfile } from "./tap-fields.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const objective = { action: "inspect", timeoutMs: 100 };
const plan = compileReactions(
  "inspection",
  [
    { id: "begin", when: "program.started", intent: "inspect" },
    { id: "accept", when: "check.passed", intent: "success" },
    { id: "reject", when: "check.failed", intent: "failure" },
    { id: "lost", when: "check.unknown", intent: "uncertain" },
    { id: "late", when: "check.expired", intent: "expired" },
  ],
  { objective },
);
const ANSWERED = 3;
const CLOSED = 4;
const SAMPLE_SCORE = 5;
const ORIGINAL_SCORE = 9;
const FORBIDDEN_LAYER2 = /signal|reward|credit|allocat/iu;
const profile: TapProfile & JsonObject = {
  id: "progress",
  revision: 1,
  reader: "auditor",
  fields: ["phase", "receipt.outcome", "annotation.fields.score"],
  retention: 12,
};
const id = "first";
const subscribe: JsonObject = { action: "subscribe", id, profile };
const address: JsonObject = { id, subscriber: profile.id, revision: profile.revision };
const read: JsonObject = { ...address, action: "deltas", after: 0, limit: 12 };
const ack: JsonObject = { ...address, action: "ack", through: 4 };
const revoke: JsonObject = { ...address, action: "revoke" };

function start(db: WorkflowStore, run: string, split?: string): string {
  const journal = reactions(db);
  const admitted = split ? compileProgram(program({
    name: "audit",
    initial: {},
    rules: [
      on({ id: "inspect", when: "program.started" }, ({ request }) => request("inspect", {})),
      on({ id: "done", when: "inspected" }, ({ stop }) => stop("success")),
    ],
  }), {
    ...objective,
    contract: {
      scope: "audit", limit: 1, proof: "inspected",
      effects: { inspect: { input: {}, outcomes: { inspected: { subject: "string", code: "string", split: "string" } } } },
    },
  }) : plan;
  const binding = { launch: run, realm: { run, id: run, revision: 1 }, child: run, generation: 1 };
  journal.admit(
    { principal: "host", launchKey: run, binding, input: "private", version: 1, plan: admitted, objective: admitted.objective },
    0,
  );
  const request = journal.commit(run, 0, { input: { kind: "reduce" }, at: 1 })?.request;
  if (!request) {
    throw new Error("Missing committed request");
  }
  journal.commit(run, 1, { input: { kind: "dispatch", binding }, at: 2 });
  const receipt = {
    request, application: "private", outcome: split ? "inspected" : "check.passed",
    ...(split && { fields: { subject: "private", code: "held-out", split } }),
  };
  journal.commit(run, 2, { input: { kind: "receipt", receipt }, at: 3 });
  return request.operation;
}

function finish(db: WorkflowStore, run: string): void {
  reactions(db).commit(run, ANSWERED, { input: { kind: "reduce" }, at: CLOSED });
}

function report(operation: string, score: number): JsonObject {
  const fields = { score, detail: "private" };
  const record = { key: "measurement", version: 1, operation, kind: "quality", fields };
  return { action: "annotate", id, record };
}

test("completed runs expose only the pinned reader's selected fields until revocation", () => {
  using db = new WorkflowStore(":memory:");
  const operation = start(db, id);
  finish(db, id);
  const taps = new Taps(db);
  expect(() => taps.submit(subscribe, "auditor")).toThrow();
  expect(() => taps.submit({ ...subscribe, id: "missing" }, "host")).toThrow();
  taps.submit(subscribe, "host");
  taps.submit(subscribe, "host");
  expect(() => taps.submit({ ...subscribe, profile: { ...profile, fields: ["action"] } }, "host")).toThrow();
  expect(() => taps.submit({ ...subscribe, profile: { ...profile, reader: "other" } }, "host")).toThrow();
  for (const field of ["payload", "request", "receipt.request.payload", "annotation.fields.token"]) {
    const unsafe = { ...profile, revision: 2, fields: [field] };
    expect(() => taps.submit({ ...subscribe, profile: unsafe }, "host")).toThrow();
  }
  expect(() => taps.submit(report(operation, 1), "auditor")).toThrow();
  expect(() => taps.submit(report("unknown", 1), "host")).toThrow();
  expect(() => taps.submit(read, "other")).toThrow();
  expect(() => taps.submit(ack, "other")).toThrow();
  expect(() => taps.submit(revoke, "auditor")).toThrow();
  const page = taps.submit(read, "auditor");
  expect(JSON.stringify(page)).not.toContain("private");
  expect(page).toMatchObject({
    head: 4,
    deltas: [
      { fields: { phase: "committed" } },
      { fields: { phase: "sent" } },
      { fields: { phase: "answered", "receipt.outcome": "check.passed" } },
      { fields: { phase: "closed" } },
    ],
  });
  taps.submit(revoke, "host");
  taps.submit(revoke, "host");
  expect(() => taps.submit(read, "auditor")).toThrow();
  expect(() => taps.submit(ack, "auditor")).toThrow();
  expect(() => taps.submit(subscribe, "host")).toThrow();
});

test("a stalled reader loses only its own expired prefix and cannot jump delivery or acknowledgement", () => {
  using db = new WorkflowStore(":memory:");
  const operation = start(db, id);
  const taps = new Taps(db);
  const slow = { ...profile, id: "slow", retention: 2 };
  taps.submit(subscribe, "host");
  taps.submit({ ...subscribe, profile: slow }, "host");
  const journal = reactions(db);
  const enabled = journal.history(id);
  taps.submit(report(operation, 2), "host");
  expect(journal.history(id)).toEqual(enabled);
  finish(db, id);
  expect(journal.read(id).cut.disposition).toBe("success");
  expect(() => taps.submit(ack, "auditor")).toThrow();
  expect(() => taps.submit({ ...read, after: 2 }, "auditor")).toThrow();
  expect(() => taps.submit({ ...read, limit: 65 }, "auditor")).toThrow();
  expect(taps.submit(read, "auditor")).toMatchObject({ head: 5, acknowledged: 0 });
  taps.submit(ack, "auditor");
  const next = { ...read, subscriber: slow.id, limit: 1 };
  expect(taps.submit(next, "auditor")).toMatchObject({
    acknowledged: 0,
    through: 4,
    gap: { from: 1, through: 3 },
    deltas: [{ cursor: 4, source: "annotation", fields: { "annotation.fields.score": 2 } }],
  });
  expect(() => taps.submit({ ...ack, subscriber: slow.id, through: 5 }, "auditor")).toThrow();
  expect(taps.submit({ ...next, after: 4 }, "auditor")).toMatchObject({
    through: 5,
    deltas: [{ cursor: 5, seq: 4, fields: { phase: "closed" } }],
  });
  expect(taps.submit(read, "host")).toMatchObject({ acknowledged: 4 });
});

test("a new revision pins a fresh reader, field set and delivery cursor", () => {
  using db = new WorkflowStore(":memory:");
  const operation = start(db, id);
  const taps = new Taps(db);
  const narrow = { ...profile, revision: 2, reader: "second", fields: ["annotation.fields.score"] };
  const next = { ...read, revision: narrow.revision };
  const confirm = { ...ack, revision: narrow.revision };
  taps.submit(subscribe, "host");
  taps.submit({ ...subscribe, profile: narrow }, "host");
  taps.submit(report(operation, 0), "host");
  taps.submit(read, "auditor");
  taps.submit(ack, "auditor");
  expect(() => taps.submit(next, "auditor")).toThrow();
  expect(() => taps.submit(confirm, "second")).toThrow();
  expect(() => taps.submit({ ...next, after: 1 }, "second")).toThrow();
  taps.submit(revoke, "host");
  const page = taps.submit(next, "second");
  expect(page).toMatchObject({
    acknowledged: 0,
    deltas: [{ fields: {} }, { fields: {} }, { fields: {} }, { fields: { "annotation.fields.score": 0 } }],
  });
  expect(JSON.stringify(page)).not.toContain("phase");
  expect(JSON.stringify(page)).not.toContain("private");
  expect(() => taps.submit(confirm, "auditor")).toThrow();
  taps.submit(confirm, "second");
  expect(taps.submit(next, "second")).toMatchObject({ acknowledged: CLOSED });
});

test("same operation address on another binding cannot carry observations or cursor state", () => {
  using db = new WorkflowStore(":memory:");
  const operation = start(db, id);
  const second = "second";
  expect(start(db, second)).toBe(operation);
  const taps = new Taps(db);
  taps.submit(subscribe, "host");
  taps.submit(report(operation, ORIGINAL_SCORE), "host");
  taps.submit(read, "auditor");
  taps.submit(ack, "auditor");
  expect(() => taps.submit({ ...read, id: second }, "auditor")).toThrow();
  taps.submit({ ...subscribe, id: second }, "host");
  expect(taps.submit({ ...read, id: second }, "auditor")).toMatchObject({ head: 3, acknowledged: 0 });
  taps.submit({ ...report(operation, 0), id: second }, "host");
  expect(taps.submit({ ...read, id: second, after: 3 }, "auditor")).toMatchObject({
    head: 4,
    deltas: [{ sign: 1, status: "accepted", fields: { "annotation.fields.score": 0 } }],
  });
  expect(taps.submit(read, "auditor")).toMatchObject({ acknowledged: 4, head: 4 });
});

test("a delayed contradiction retracts once across reopen and unacknowledged pages replay unchanged", () => {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-taps.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing observation database directory");
  }
  const path = `${directory}/workflows.sqlite`;
  try {
    let operation: string;
    {
      using db = new WorkflowStore(path);
      operation = start(db, id);
      finish(db, id);
      const taps = new Taps(db);
      taps.submit(subscribe, "host");
      taps.submit(report(operation, ORIGINAL_SCORE), "host");
      taps.submit(report(operation, ORIGINAL_SCORE), "host");
      expect(taps.submit(read, "auditor")).toMatchObject({ head: 5 });
      taps.submit({ ...ack, through: 5 }, "auditor");
    }
    const resume = { ...read, after: 5 };
    let pending: unknown;
    {
      using db = new WorkflowStore(path);
      const taps = new Taps(db);
      taps.submit(report(operation, 1), "host");
      pending = taps.submit(resume, "auditor");
      expect(pending).toMatchObject({
        acknowledged: 5,
        head: 7,
        through: 7,
        deltas: [
          { cursor: 6, sign: -1, status: "accepted", fields: { "annotation.fields.score": ORIGINAL_SCORE } },
          { cursor: 7, sign: 1, status: "disputed", fields: {} },
        ],
      });
    }
    using db = new WorkflowStore(path);
    const taps = new Taps(db);
    taps.submit(report(operation, 1), "host");
    taps.submit(report(operation, ORIGINAL_SCORE), "host");
    expect(taps.submit(resume, "auditor")).toEqual(pending);
    taps.submit({ ...ack, through: 7 }, "auditor");
    taps.submit({ ...ack, through: 7 }, "auditor");
    expect(() => taps.submit(ack, "auditor")).toThrow();
    expect(taps.submit({ ...read, after: 7 }, "auditor")).toEqual({
      head: 7,
      through: 7,
      acknowledged: 7,
      deltas: [],
    });
    expect(reactions(db).read(id)).toMatchObject({ revision: 4, cut: { disposition: "success" } });
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
});

test("delayed decision evidence and a new measurement version do not replace one another", () => {
  using db = new WorkflowStore(":memory:");
  const operation = start(db, id);
  const taps = new Taps(db);
  const record = { key: "sample", version: 1, operation, kind: "rating", fields: { score: 2, count: 8 } };
  const send = { action: "annotate", id, record };
  taps.submit(send, "host");
  taps.submit({ ...send, record: { ...record, fields: { count: 8, score: 2 } } }, "host");
  finish(db, id);
  taps.submit({ ...send, record: { ...record, version: 2, fields: { score: 3 } } }, "host");
  taps.submit({ ...send, record: { ...record, kind: "decision", fields: { score: 4 } } }, "host");
  taps.submit(subscribe, "host");
  taps.submit({ ...read, limit: 3 }, "auditor");
  expect(taps.submit({ ...read, after: 3 }, "auditor")).toMatchObject({
    head: 7,
    deltas: [
      { cursor: 4, kind: "rating", version: 1, fields: { "annotation.fields.score": 2 } },
      { cursor: 5, seq: 4, fields: { phase: "closed" } },
      { cursor: 6, kind: "rating", version: 2, fields: { "annotation.fields.score": 3 } },
      { cursor: 7, kind: "decision", operation, fields: { "annotation.fields.score": 4 } },
    ],
  });
});

test("workflows.sqlite stays domain-blind with zero signal, reward, credit, or allocation schema objects", () => {
  using db = new WorkflowStore(":memory:");
  const operation = start(db, id);
  finish(db, id);
  const taps = new Taps(db);
  taps.submit(subscribe, "host");
  taps.submit(report(operation, SAMPLE_SCORE), "host");
  expect(() => taps.submit({ ...address, action: "allocations", after: 0, limit: 12 }, "auditor")).toThrow();
  expect(() =>
    taps.submit({ ...subscribe, profile: { ...profile, revision: 2, signals: [] } }, "host"),
  ).toThrow();
  const objects = db.db
    .query<{ name: string; sql: string | null }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'view', 'trigger')",
    )
    .all();
  for (const entry of objects) {
    expect(FORBIDDEN_LAYER2.test(entry.name)).toBe(false);
    expect(FORBIDDEN_LAYER2.test(entry.sql ?? "")).toBe(false);
  }
});

test("an operation lineage grant never reveals a sealed application or its note address", () => {
  using db = new WorkflowStore(":memory:");
  const operation = start(db, id, "exam");
  const taps = new Taps(db);
  const fields = ["input.kind", "operation.decision", "subject", "code", "operation", "receipt.fields.code"];
  taps.submit({ ...subscribe, profile: { ...profile, fields } }, "host");
  taps.submit(report(operation, 1), "host");
  const page = taps.submit(read, "auditor");
  expect(page).toMatchObject({ head: ANSWERED, through: ANSWERED });
  const wire = JSON.stringify(page);
  for (const privateField of ["private", "held-out", "measurement", "causality"]) {
    expect(wire).not.toContain(privateField);
  }
});

test("an unlinked receipt cannot inherit an unrelated decision", () => {
  using db = new WorkflowStore(":memory:");
  start(db, id, "train");
  const taps = new Taps(db);
  const fields = ["operation.decision", "subject", "code", "version"];
  taps.submit({ ...subscribe, profile: { ...profile, fields } }, "host");
  expect(taps.submit(read, "auditor")).toMatchObject({
    deltas: [
      { fields: {} },
      { fields: {} },
      { fields: { subject: "private", code: "held-out", version: 1 }, causality: [] },
    ],
  });
});
