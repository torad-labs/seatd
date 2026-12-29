import { expect, test } from "bun:test";
import { type Batch, compileReactions } from "@seatd/program/reactions";
import { storeDirectory } from "./_tap.ts";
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
/** The waiting slots of `wide` and `late` below in the order they are due a place: one of each batch in turn. */
const WAITING = ["b", "y", "c", "z", "d", "e", "f"];
/** How many are ahead of each waiting slot of `wide` once `b` and `y` have their places. */
const AFTER_REOPEN = "0 2 3 4";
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
  using dir = storeDirectory();
  const path = `${dir.path}/workflows.sqlite`;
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
});

test("one service revision is bound through cleanup, whatever a batch asks for", () => {
  using db = new WorkflowStore(":memory:");
  const store = new Batches(db);
  const batch = { ...work("a", "b", "c"), capacity: 1 };
  const original = store.admit("first", plan, batch);
  expect(store.admit("first", plan, batch)).toEqual(original);
  expect(() => store.admit("first", plan, work("d"))).toThrow("Conflicting batch");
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

function isActive({ state }: { state: string }): boolean {
  return state === "active";
}

/** The slots at work, of every batch. */
function atWork(store: Batches): BatchRecord["slots"] {
  return store.claim().flatMap(({ slots }) => slots.filter(isActive));
}

/** Ends the slot `id` of `batch` well, gives its place on, and answers the slots that started by it. */
function freed(store: Batches, batch: BatchRecord, id: string): string[] {
  const before = new Set(atWork(store).map((slot) => slot.run));
  store.finish(run(batch, id), done);
  return atWork(store)
    .filter((slot) => !before.has(slot.run))
    .map((slot) => slot.id);
}

test("slots beyond a service's queue wait in the store and take places in turn, across a reopen", () => {
  using dir = storeDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  const due: string[] = [];
  const started: string[] = [];
  {
    using db = new WorkflowStore(path);
    const store = new Batches(db);
    // A service of two places that takes two more: nine slots are asked of it, and all are stored.
    const wide = store.admit("wide", plan, work("a", "b", "c", "d", "e", "f"));
    const late = store.admit("late", plan, work("x", "y", "z"));
    store.claim();
    expect(states(store, "wide")).toEqual(["active", "queued", "queued", "queued", "queued", "queued"]);
    expect(states(store, "late")).toEqual(["active", "queued", "queued"]);
    const waiting = [...store.waiting("wide"), ...store.waiting("late")];
    waiting.sort((one, other) => one.ahead - other.ahead);
    const places = [...WAITING.keys()].map((index) => [index, "meter"]);
    expect(waiting.map((row) => [row.ahead, row.service])).toEqual(places);
    const ids = new Map([...wide.slots, ...late.slots].map((slot) => [slot.run, slot.id]));
    due.push(...waiting.map((row) => ids.get(row.run) ?? ""));
    // Neither batch is passed over: they take the places one each, in turn.
    expect(due).toEqual(WAITING);
    started.push(...freed(store, wide, "a"), ...freed(store, late, "x"));
  }
  using db = new WorkflowStore(path);
  const store = new Batches(db);
  const wide = store.read("wide");
  const late = store.read("late");
  if (!(wide && late)) {
    throw new Error("Missing stored batches");
  }
  expect(
    store
      .waiting("wide")
      .map(({ ahead }) => ahead)
      .join(" "),
  ).toBe(AFTER_REOPEN);
  for (const id of ["b", "y", "c", "z", "d", "e"]) {
    const batch = [wide, late].find(({ slots }) => slots.some((slot) => slot.id === id)) ?? wide;
    started.push(...freed(store, batch, id));
  }
  expect(started).toEqual(due);
  store.finish(run(wide, "f"), done);
  expect(store.pending()).toEqual([]);
  // Each slot was given a place once.
  const events = [...store.events("wide"), ...store.events("late")];
  const grants = events.filter(isActive).map((event) => event.run);
  expect(grants).toHaveLength(new Set(grants).size);
  expect(grants).toHaveLength(wide.slots.length + late.slots.length);
});

test("a batch at its own capacity waits beside free places of its service, whatever it asks for", () => {
  using db = new WorkflowStore(":memory:");
  const store = new Batches(db);
  const pool = { ...service, capacity: 4, queue: 1 };
  const narrow = { ...work("a", "b", "c", "d"), capacity: 1, service: pool };
  store.admit("first", plan, narrow);
  store.admit("second", plan, narrow);
  store.claim();
  expect(states(store, "first")).toEqual(["active", "queued", "queued", "queued"]);
  expect(states(store, "second")).toEqual(["active", "queued", "queued", "queued"]);
  store.cancel("first", "b");
  expect(states(store, "first")).toEqual(["active", "cancelled", "queued", "queued"]);
});
