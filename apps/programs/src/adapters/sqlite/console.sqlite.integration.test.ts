import { expect, test } from "bun:test";
import { admitPair, binding, run } from "./_causal.ts";
import { Batches } from "./batches.sqlite.ts";
import { consoleRead } from "./console.sqlite.ts";
import { schema } from "./link-state.sqlite.ts";
import { reactions } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const excludedFields = /document|primary|argv|payload|checkpoint|fingerprint/iu;
const eventPageSize = 25;
const runPageSize = 50;

test("the console follows real requests and branches without exposing plan or request data", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const journal = reactions(store);
  const request = journal.commit(run, 0, { at: 1, input: { kind: "reduce" } })?.request;
  if (!request) {
    throw new Error("Expected a committed request");
  }
  journal.commit(run, 1, { at: 2, input: { kind: "dispatch", binding } });
  store.db.run("PRAGMA query_only=ON");
  const query = new URLSearchParams({ id: run });
  const result = consoleRead(store.db, query);
  expect(result).toMatchObject({
    id: run,
    name: "paired",
    phase: "sent",
    hasJournal: true,
    revision: 2,
    events: [
      { seq: 2, kind: "dispatch", phase: "sent", action: "prepare", operation: request.operation },
      { seq: 1, kind: "reduce", phase: "committed", action: "prepare", operation: request.operation },
    ],
    more: false,
  });
  expect(result.nodes).toContainEqual(
    expect.objectContaining({ id: "begin", kind: "request", when: "program.started", action: "prepare" }),
  );
  expect(result.nodes).toContainEqual(
    expect.objectContaining({ id: "edit", kind: "choose", when: "ready", actions: ["finish", "prepare"] }),
  );
  expect(result.nodes).toContainEqual({ id: "progress", kind: "reducer", when: "ready" });
  expect(JSON.stringify(result)).not.toMatch(excludedFields);
  expect(consoleRead(store.db, query)).toEqual(result);
  expect(consoleRead(store.db, new URLSearchParams("phase=sen"))).toEqual({ runs: [], more: false });
  expect(consoleRead(store.db, new URLSearchParams({ q: "AIR", phase: "sent" }))).toEqual({
    runs: [{ id: run, phase: "sent", revision: 2, started: 0 }],
    more: false,
  });
});

test("the event cursor excludes its boundary and keeps current metadata on older pages", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  store.db.run(
    `WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM series WHERE n<26)
     INSERT INTO reaction_entries SELECT ?,n,json_object('seq',n,'at',n,
       'input',json_object('kind','keyed','scope','turn','key','private-key','payload','private-body'),
       'cut',json_object('phase','waiting','cause',n)) FROM series`,
    [run],
  );
  store.db.run(
    `UPDATE reaction_runs SET revision=26,phase='waiting',
       snapshot=json_set(snapshot,'$.keyedScopes.turn',
         json_object('activeKey','private-key','epoch',2,'supersededKeys',json_array('private-old')))`,
  );
  const query = new URLSearchParams({ id: run });
  const deadline = 100;
  store.db.run(schema);
  store.db.run("INSERT INTO extension_links VALUES(?, 'left','child','private-pin','host',3,'attached')", [
    run,
  ]);
  store.db.run("INSERT INTO reaction_awakeables VALUES(?,?,?,?,?,NULL,?,?,NULL)", [
    "private-token",
    run,
    "reply",
    "wait",
    2,
    deadline,
    "pending",
  ]);
  const page = consoleRead(store.db, query);
  expect(page.pending).toEqual([{ port: "reply", rule: "wait", epoch: 2, deadline }]);
  expect(page.attached).toEqual([
    { port: "left", child: "child", hasJournal: 0, epoch: 3, state: "attached" },
  ]);
  expect(page.events).toHaveLength(eventPageSize);
  expect(page.more).toBe(true);
  expect(page.keyed).toEqual([{ scope: "turn", epoch: 2, active: true, superseded: 1 }]);
  expect(JSON.stringify(page)).not.toContain("private-");
  query.set("before", "2");
  expect(consoleRead(store.db, query)).toMatchObject({
    revision: 26,
    events: [{ seq: 1, kind: "keyed", scope: "turn", cause: 1 }],
    more: false,
  });
});

test("queued slots page in admission order and expose the batch plan but not slot subjects", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const batches = new Batches(store);
  const slots = Array.from({ length: 51 }, (_, i) => ({ id: `slot-${i}`, subject: `secret-${i}` }));
  const batch = batches.admit("work", reactions(store).admission(run).plan, {
    version: 1,
    capacity: 2,
    maxActions: 51,
    slots,
  });
  const query = new URLSearchParams({ phase: "queued", q: "work" });
  const page = consoleRead(store.db, query);
  expect(page.runs).toHaveLength(runPageSize);
  expect(page.more).toBe(true);
  query.set("offset", String(runPageSize));
  const [first] = batch.slots;
  if (!first) {
    throw new Error("Missing first slot");
  }
  expect(consoleRead(store.db, query)).toEqual({
    runs: [{ id: first.run, batch: "work", phase: "queued", started: 0, revision: 0 }],
    more: false,
  });
  const result = consoleRead(store.db, new URLSearchParams({ id: first.run }));
  expect(result).toMatchObject({
    name: "paired",
    batch: "work",
    slot: "slot-0",
    capacity: 2,
    phase: "queued",
    hasJournal: false,
    events: [],
    more: false,
  });
  expect(JSON.stringify(result)).not.toContain("secret-");
  expect(consoleRead(store.db, new URLSearchParams("q=%25"))).toEqual({ runs: [], more: false });
});

test("an endpoint before binding is visible without projecting credentials or claiming execution", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const { plan } = reactions(store).admission(run);
  store.db.run("CREATE TABLE endpoints(run TEXT PRIMARY KEY, record TEXT NOT NULL)");
  store.db.run("INSERT INTO endpoints VALUES(?,?)", [
    "starting",
    JSON.stringify({ plan, started: 1, launchKey: "private-key" }),
  ]);
  const result = consoleRead(store.db, new URLSearchParams({ id: "starting" }));
  expect(result).toMatchObject({ phase: "starting", hasJournal: false, events: [] });
  expect(JSON.stringify(result)).not.toContain("private-key");
  expect(consoleRead(store.db, new URLSearchParams({ phase: "starting" })).runs).toHaveLength(1);
});
