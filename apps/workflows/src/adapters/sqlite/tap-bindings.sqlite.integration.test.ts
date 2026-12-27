import { expect, test } from "bun:test";
import { cap, on, program } from "@seatd/program/program";
import { compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { start, storeDirectory, withTapStore } from "./_tap.ts";
import { verifiedPlan } from "./_verified-plan.ts";
import { reactions } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const ANSWERED = 3;
const CLOSED = 4;
const id = "document";
const profile = { id: "events", revision: 1, reader: "auditor", retention: 32 };
const subscribe: JsonObject = { id, action: "subscribe" };
const address: JsonObject = { id, subscriber: profile.id, revision: 1 };
const read: JsonObject = { ...address, action: "deltas", after: 0, limit: 32 };
const revoke: JsonObject = { ...address, action: "revoke" };
const lineage: JsonObject = {
  ...profile,
  fields: ["input.kind", "operation.decision", "operation", "version", "subject", "event"],
};

function disputeOperation(taps: Taps, operation: string, override: JsonObject): void {
  const unit = { key: "private", kind: "inspected", version: 1, operation, ...override };
  for (const score of [1, 0, 0]) {
    taps.submit({ action: "annotate", id, record: { ...unit, fields: { score, detail: "hidden" } } }, "host");
  }
}

test("a linked grant receives only the exact applied dispute, even across a page boundary", () => {
  withTapStore((path) => {
    {
      using db = new WorkflowStore(path);
      const operation = start(db, id, "train");
      const taps = new Taps(db);
      taps.submit({ ...subscribe, profile: lineage }, "host");
      expect(() => taps.submit({ id, action: "annotate", record: {} }, "auditor")).toThrow("Host authority");
      for (const foreign of [{ key: "foreign" }, { version: 2 }, { kind: "incorrect" }]) {
        disputeOperation(taps, operation, foreign);
      }
      expect(taps.submit(read, "auditor")).toMatchObject({ head: ANSWERED });
      disputeOperation(taps, operation, {});
      reactions(db).commit(id, ANSWERED, { input: { kind: "reduce" }, at: CLOSED });
      expect(taps.submit({ ...read, after: ANSWERED, limit: 1 }, "auditor")).toMatchObject({
        head: CLOSED + 2,
        deltas: [
          {
            cursor: ANSWERED + 1,
            source: "annotation",
            key: "private",
            version: 1,
            operation,
            kind: "inspected",
            sign: -1,
            status: "accepted",
            fields: {},
          },
        ],
      });
    }
    using reopened = new WorkflowStore(path);
    const taps = new Taps(reopened);
    const page = taps.submit({ ...read, after: ANSWERED + 1 }, "auditor");
    expect(page).toMatchObject({
      through: CLOSED + 2,
      deltas: [
        { cursor: ANSWERED + 2, source: "annotation", sign: 1, status: "disputed", fields: {} },
        { cursor: CLOSED + 2, source: "reaction", seq: CLOSED },
      ],
    });
    expect(JSON.stringify(page)).not.toContain("hidden");
  });
});

test("a disputed sealed application does not advance a lineage cursor", () => {
  withTapStore((path) => {
    using db = new WorkflowStore(path);
    const operation = start(db, id, "exam");
    const taps = new Taps(db);
    taps.submit({ ...subscribe, profile: lineage }, "host");
    disputeOperation(taps, operation, {});
    expect(taps.submit(read, "auditor")).toMatchObject({ head: ANSWERED });
  });
});

function inspectionPlan(): ReactionPlan {
  const outcome = {
    subject: "string",
    code: "string",
    split: "string",
    suite: "string",
    applied: "string",
    proposed: "string",
    unassisted: "boolean",
    baselineClean: "boolean",
    completeContributors: "boolean",
  } as const;
  const tool = cap.program("checker", {
    cmd: ["checker"],
    io: "jsonl",
    actions: { inspect: { input: {}, outcomes: { inspected: outcome } } },
    signals: [
      {
        on: "inspected",
        issuer: "checker",
        suite: "document@1",
        label: "document@1",
        translate: { good: "pass", equivalent: "pass", broken: "fail" },
        values: { pass: 1, fail: 0 },
        credit: { via: "operation.decision", policy: "isolated@1", role: "author" },
      },
    ],
  });
  return compileProgram(
    program({
      name: "inspection",
      caps: [tool],
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) =>
          request("checker.inspect", {}, { cap: "checker" }),
        ),
        on({ id: "done", when: "inspected" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

test("an admitted profile creates a host-only grant that cannot be widened or revived", () => {
  using dir = storeDirectory();
  using db = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const plan = verifiedPlan(inspectionPlan());
  const journal = reactions(db);
  const binding = { launch: id, realm: { run: id, id, revision: 1 }, child: id, generation: 1 };
  journal.admit(
    {
      principal: "host",
      launchKey: id,
      binding,
      input: "private",
      version: 1,
      plan,
      objective: plan.objective,
    },
    0,
  );
  const taps = new Taps(db);
  taps.activate(id);
  const query = { ...read, subscriber: "binding-checker" };
  expect(taps.submit(query, "host")).toMatchObject({ head: 0 });
  expect(() => taps.submit(query, "auditor")).toThrow();
  expect(() =>
    taps.submit({ ...subscribe, profile: { ...lineage, id: query.subscriber } }, "host"),
  ).toThrow();
  const request = journal.commit(id, 0, { input: { kind: "reduce" }, at: 1 })?.request;
  if (!request) {
    throw new Error("Missing inspection");
  }
  journal.commit(id, 1, { input: { kind: "dispatch", binding }, at: 2 });
  const receipt = {
    request,
    application: "applied",
    outcome: "inspected",
    fields: {
      subject: "sensitive",
      code: "good",
      split: "train",
      suite: "unapproved@1",
      applied: "patch",
      proposed: "patch",
      unassisted: true,
      baselineClean: true,
      completeContributors: true,
    },
  };
  journal.commit(id, 2, { input: { kind: "receipt", receipt }, at: ANSWERED });
  expect(JSON.stringify(taps.submit(query, "host"))).not.toContain("sensitive");
  taps.submit({ ...revoke, subscriber: query.subscriber }, "host");
  taps.activate(id);
  expect(() => taps.submit(query, "host")).toThrow();
});

function recordInspection(path: string, query: JsonObject): { operation: string; reply: unknown } {
  const plan = verifiedPlan(inspectionPlan());
  const binding = { launch: id, realm: { run: id, id, revision: 1 }, child: id, generation: 1 };
  using db = new WorkflowStore(path);
  const journal = reactions(db);
  journal.admit(
    {
      principal: "host",
      launchKey: id,
      binding,
      input: "sample",
      version: 1,
      plan,
      objective: plan.objective,
    },
    0,
  );
  const taps = new Taps(db);
  taps.activate(id);
  const request = journal.commit(id, 0, { input: { kind: "reduce" }, at: 1 })?.request;
  if (!request) {
    throw new Error("Missing inspection");
  }
  journal.commit(id, 1, { input: { kind: "dispatch", binding }, at: 2 });
  const fields = {
    subject: "candidate",
    code: "good",
    split: "train",
    suite: "document@1",
    applied: "patch",
    proposed: "patch",
    unassisted: true,
    baselineClean: true,
    completeContributors: true,
  };
  journal.commit(id, 2, {
    input: {
      kind: "receipt",
      receipt: { request, application: "applied", outcome: "inspected", fields },
    },
    at: ANSWERED,
  });
  journal.commit(id, ANSWERED, { input: { kind: "reduce" }, at: CLOSED });
  return { operation: request.operation, reply: taps.submit(query, "host") };
}

for (const correction of [{ code: "broken" }, { consistent: false }]) {
  test(`one host contradiction withdraws the matching receipt once: ${JSON.stringify(correction)}`, () => {
    using dir = storeDirectory();
    const path = `${dir.path}/workflows.sqlite`;
    const query = { ...read, subscriber: "binding-checker" };
    const { operation, reply } = recordInspection(path, query);
    expect(reply).toMatchObject({ head: CLOSED });
    using reopened = new WorkflowStore(path);
    const reader = new Taps(reopened);
    const record = {
      key: "candidate",
      version: 1,
      operation,
      kind: "inspected",
      fields: { suite: "document@1", ...correction },
    };
    const change = { action: "annotate", id, record };
    expect(() => reader.submit(change, "auditor")).toThrow("Host authority");
    reader.submit(change, "host");
    const after = { ...query, after: CLOSED };
    expect(reader.submit(after, "host")).toMatchObject({
      head: CLOSED + 2,
      deltas: [
        { sign: -1, status: "accepted", operation },
        { sign: 1, status: "disputed", operation },
      ],
    });
    reader.submit(change, "host");
    expect(reader.submit({ ...query, after: CLOSED + 2 }, "host")).toMatchObject({ deltas: [] });
  });
}
