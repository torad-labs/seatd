import { expect, test } from "bun:test";
import { type Batch, compileReactions } from "@seatd/workflow/reactions";
import { Batches, type BatchRecord } from "./batches.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const plan = compileReactions(
  "measure",
  [
    { id: "start", when: "program.started", intent: "measure" },
    { id: "accept", when: "check.passed", intent: "success" },
    { id: "reject", when: "check.failed", intent: "failure" },
    { id: "lost", when: "check.unknown", intent: "uncertain" },
    { id: "late", when: "check.expired", intent: "expired" },
  ],
  {
    objective: {
      action: "measure",
      timeoutMs: 100,
      endpoint: {
        template: { id: "meter", argv: ["meter"], cwd: "/tmp", workspace: "shared", adapter: "test" },
        actions: ["measure"],
        catalog: { adapter: "test", revision: "1" },
        cleanupMs: 100,
      },
    },
  },
);

const service = { id: "meter", revision: "first", capacity: 2, queue: 2 };
const done = { disposition: "success", isQuarantined: false };
const unknown = { disposition: "uncertain", isQuarantined: true };

function work(...names: string[]): Batch {
  const slots = names.map((id) => ({ id, subject: `sample-${id}` }));
  return { version: 1, capacity: 2, slots, maxActions: slots.length, service };
}

function run(record: BatchRecord, id: string): string {
  const entry = record.slots.find((slot) => slot.id === id);
  if (!entry) {
    throw new Error(`Missing slot: ${id}`);
  }
  return entry.run;
}

function states(store: Batches, id: string): string[] | undefined {
  return store.read(id)?.slots.map((slot) => slot.state);
}

test("durable turns share capacity, preserve FIFO and isolate withdrawals across clients", () => {
  using db = new WorkflowStore(":memory:");
  const store = new Batches(db);
  const first = store.admit("first", plan, work("one", "two"));
  const second = store.admit("second", plan, work("one", "two"));
  expect(store.claim().map((client) => client.id)).toEqual(["first", "second"]);
  expect(states(store, "first")).toEqual(["active", "queued"]);
  expect(states(store, "second")).toEqual(["active", "queued"]);
  expect(run(first, "one")).not.toBe(run(second, "one"));
  expect(second.slots.at(0)?.ticket).toEqual({
    provider: "meter",
    client: "second",
    id: run(second, "one"),
    revision: "first",
  });

  store.cancel("first", "one");
  store.cancel("first", "one");
  store.claim();
  expect(states(store, "first")).toEqual(["withdrawing", "queued"]);
  store.finish(run(first, "one"), done);
  store.claim();
  expect(states(store, "first")).toEqual(["cancelled", "active"]);
  expect(states(store, "second")).toEqual(["active", "queued"]);
  store.finish(run(first, "one"), unknown);
  store.finish(run(second, "one"), done);
  store.claim();
  expect(states(store, "second")).toEqual(["settled", "active"]);
  expect(store.events("first").map((event) => event.state)).toEqual([
    "queued",
    "queued",
    "active",
    "withdrawing",
    "cancelled",
    "active",
  ]);
});

test("reopen keeps an uncertain invocation charged until reconciliation of that exact run", () => {
  const dir = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-batch.XXXXXX"]).stdout.toString().trim();
  if (!dir) {
    throw new Error("Missing batch database directory");
  }
  const path = `${dir}/workflows.sqlite`;
  try {
    const batch = { ...work("a", "b"), capacity: 1 };
    let before: BatchRecord;
    {
      using db = new WorkflowStore(path);
      const store = new Batches(db);
      before = store.admit("client", plan, batch);
      store.claim();
      store.finish(run(before, "a"), unknown);
    }
    using db = new WorkflowStore(path);
    const store = new Batches(db);
    const restored = store.admit("client", plan, batch);
    expect(restored.slots.at(0)?.ticket).toEqual(before.slots.at(0)?.ticket);
    expect(store.pending()).toEqual([restored]);
    store.finish(run(before, "b"), done);
    store.finish("unrelated", done);
    expect(store.claim()).toEqual([]);
    expect(states(store, "client")).toEqual(["quarantined", "queued"]);
    store.finish(run(before, "a"), done);
    store.claim();
    expect(states(store, "client")).toEqual(["settled", "active"]);
    store.finish(run(before, "a"), unknown);
    store.finish(run(before, "b"), done);
    expect(store.pending()).toEqual([]);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", dir]);
  }
});

test("queue bounds count blocked clients and bind one service revision through cleanup", () => {
  using db = new WorkflowStore(":memory:");
  const store = new Batches(db);
  const batch = { ...work("a", "b", "c"), capacity: 1 };
  const original = store.admit("first", plan, batch);
  expect(store.admit("first", plan, batch)).toEqual(original);
  expect(() => store.admit("first", plan, work("d"))).toThrow("Conflicting batch");
  expect(() => store.admit("next", plan, work("d", "e"))).toThrow("queue full");
  expect(store.read("next")).toBeUndefined();
  store.claim();
  store.cancel("first");
  store.finish(run(original, "a"), unknown);
  store.cancel("first");
  expect(states(store, "first")).toEqual(["quarantined", "cancelled", "cancelled"]);
  const next = { ...work("d"), service: { ...service, revision: "second" } };
  expect(() => store.admit("next", plan, next)).toThrow("Conflicting service");
  store.finish(run(original, "a"), done);
  expect(states(store, "first")).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect(store.admit("next", plan, next).slots.at(0)?.ticket?.revision).toBe("second");
});

test("clients cannot inflate an advertised limit or borrow an occupied slot", () => {
  using db = new WorkflowStore(":memory:");
  const store = new Batches(db);
  const client = store.admit("first", plan, work("a", "b"));
  store.claim();
  const changed = { ...work("c"), service: { ...service, capacity: 3 } };
  expect(() => store.admit("next", plan, changed)).toThrow("Conflicting service");
  store.admit("next", plan, work("c"));
  store.cancel("first", "a");
  store.finish(run(client, "a"), unknown);
  store.claim();
  expect(states(store, "next")).toEqual(["queued"]);
  store.finish(run(client, "a"), done);
  store.claim();
  expect(states(store, "next")).toEqual(["active"]);
  expect(states(store, "first")).toEqual(["cancelled", "active"]);
});

test("private slots require no provider and repeated cancellation cannot reopen a batch", () => {
  using db = new WorkflowStore(":memory:");
  const store = new Batches(db);
  const { slots } = work("a", "b");
  const client = store.admit("private", plan, { version: 1, capacity: 1, maxActions: 2, slots });
  expect(client.slots.at(0)?.ticket).toBeUndefined();
  store.claim();
  store.cancel("private");
  store.cancel("private");
  expect(states(store, "private")).toEqual(["withdrawing", "cancelled"]);
  store.finish(run(client, "a"), done);
  store.finish(run(client, "b"), done);
  expect(store.claim()).toEqual([]);
  expect(states(store, "private")).toEqual(["cancelled", "cancelled"]);
});

test("unused service slots cannot conceal excess demand behind narrower client caps", () => {
  using db = new WorkflowStore(":memory:");
  const store = new Batches(db);
  const pool = { ...service, capacity: 4, queue: 1 };
  const narrow = { ...work("a", "b"), capacity: 1, service: pool };
  store.admit("first", plan, narrow);
  expect(() => store.admit("second", plan, narrow)).toThrow("queue full");
  store.cancel("first", "b");
  store.admit("second", plan, narrow);
  store.claim();
  expect(states(store, "first")).toEqual(["active", "cancelled"]);
  expect(states(store, "second")).toEqual(["active", "queued"]);
});
