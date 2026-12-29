import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { admitPair, binding, run } from "./_causal.ts";
import { Batches } from "./batches.sqlite.ts";
import { consoleRead } from "./console.sqlite.ts";
import { schema } from "./link-state.sqlite.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const excludedFields = /document|primary|argv|payload|checkpoint|fingerprint/iu;
const excludedGraphFields = /argv|private-path|servedCheckpoint/u;
const eventPageSize = 25;
const runPageSize = 50;

function pageStamp({ stamp }: JsonObject): string {
  if (typeof stamp !== "string") {
    throw new Error("Expected a page stamp");
  }
  return stamp;
}

test("the console rejects negative run offsets and fractional history boundaries", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  expect(() => consoleRead(store.db, new URLSearchParams({ offset: "-1" }))).toThrow("Invalid offset");
  expect(() => consoleRead(store.db, new URLSearchParams({ id: run, before: "1.5" }))).toThrow(
    "Invalid before",
  );
});

test("the console follows real requests and branches without exposing plan or request data", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const journal = new ReactionStore(store);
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
  expect(consoleRead(store.db, new URLSearchParams("phase=sen"))).toMatchObject({ runs: [], more: false });
  const { runs, more } = consoleRead(store.db, new URLSearchParams({ q: "AIR", phase: "sent" }));
  expect({ runs, more }).toEqual({
    runs: [{ id: run, name: "paired", phase: "sent", revision: 2, started: 0, groupTotal: 1 }],
    more: false,
  });
});

test("a failure stop names the selected rule, not the previous request owner", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const cut = {
    phase: "closed",
    event: "absent",
    rule: "lookup",
    selected: "on.absent",
    disposition: "failure",
  };
  store.db.run("UPDATE reaction_runs SET phase='closed',revision=2,snapshot=? WHERE run=?", [
    JSON.stringify(cut),
    run,
  ]);
  store.db.run("INSERT INTO reaction_entries VALUES (?,1,?)", [
    run,
    JSON.stringify({ at: 1, input: { kind: "reduce" }, cut }),
  ]);
  store.db.run("INSERT INTO reaction_entries VALUES (?,2,?)", [
    run,
    JSON.stringify({ at: 2, input: { kind: "settleCleanup" }, cut }),
  ]);
  const result = consoleRead(store.db, new URLSearchParams({ id: run, before: "2" }));
  expect(result).toMatchObject({
    rule: "on.absent",
    events: [{ event: "absent", rule: "on.absent", disposition: "failure" }],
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
  const batch = batches.admit("work", new ReactionStore(store).admission(run).plan, {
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
  const last = consoleRead(store.db, query);
  expect(last.runs).toEqual([
    {
      id: first.run,
      name: "paired",
      batch: "work",
      slot: "slot-0",
      phase: "queued",
      started: 0,
      revision: 0,
      groupTotal: 51,
    },
  ]);
  expect(last.more).toBe(false);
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
  expect(consoleRead(store.db, new URLSearchParams("q=%25"))).toMatchObject({ runs: [], more: false });
});

test("an endpoint before binding is visible without projecting credentials or claiming execution", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const { plan } = new ReactionStore(store).admission(run);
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

test("a matching page stamp skips a refresh but callback, link and batch changes invalidate it", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const query = new URLSearchParams({ id: run });
  const initial = consoleRead(store.db, query);
  query.set("known", pageStamp(initial));
  expect(consoleRead(store.db, query)).toEqual({ unchanged: true });
  store.db.run(schema);
  store.db.run("INSERT INTO extension_links VALUES(?, 'left','child','private-pin','host',1,'attached')", [
    run,
  ]);
  const linked = consoleRead(store.db, query);
  expect(linked).toMatchObject({ revision: 0, attached: [{ child: "child", state: "attached" }] });
  query.set("known", pageStamp(linked));
  store.db.run("UPDATE extension_links SET state='running'");
  const running = consoleRead(store.db, query);
  expect(running).toMatchObject({ attached: [{ state: "running" }] });
  query.set("known", pageStamp(running));
  store.db.run("INSERT INTO reaction_awakeables VALUES(?,?,'ready','wait',1,NULL,100,'pending',NULL)", [
    "private-callback",
    run,
  ]);
  const waiting = consoleRead(store.db, query);
  expect(waiting).toMatchObject({ pending: [{ port: "ready" }] });
  expect(JSON.stringify(waiting)).not.toContain("private-");
  query.set("known", pageStamp(waiting));
  query.set("before", "1");
  expect(consoleRead(store.db, query).stamp).not.toBe(waiting.stamp);
  const batch = new Batches(store).admit("work", new ReactionStore(store).admission(run).plan, {
    version: 1,
    capacity: 1,
    maxActions: 1,
    slots: [{ id: "first", subject: "private-subject" }],
  });
  const [first] = batch.slots;
  if (!first) {
    throw new Error("Missing queued run");
  }
  const slot = new URLSearchParams({ id: first.run });
  slot.set("known", pageStamp(consoleRead(store.db, slot)));
  store.db.run("UPDATE batch_items SET state='cancelled', disposition='early-stop'");
  expect(consoleRead(store.db, slot)).toMatchObject({
    revision: 0,
    state: "cancelled",
    disposition: "early-stop",
  });
});

test("graph exposes outcome names and cluster membership without effect shapes or launch data", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const { plan } = new ReactionStore(store).admission(run);
  const caps = [
    { id: "writer", kind: "pipe-tool", mode: "exclusive", endpoint: plan.endpoint, dependsOn: ["source"] },
    { id: "source", kind: "daemon-stream", mode: "observe", events: ["ready"], source: "private-path" },
  ];
  const wires = [{ from: "source", to: "writer", port: "ready" }];
  const clusters = [{ name: "pair", caps: ["source", "writer"], ruleIds: ["edit"], wires }];
  store.db.run(
    "UPDATE reaction_runs SET admission=json_set(admission,'$.plan.caps',json(?),'$.plan.clusters',json(?))",
    [JSON.stringify(caps), JSON.stringify(clusters)],
  );
  const result = consoleRead(store.db, new URLSearchParams({ id: run }));
  expect(result.nodes).toContainEqual(
    expect.objectContaining({
      id: "writer",
      dependsOn: ["source"],
      outcomes: { prepare: ["ready"], finish: ["finished"], inspect: ["verified"] },
    }),
  );
  expect(result.nodes).toContainEqual(expect.objectContaining({ id: "pair", ruleIds: ["edit"], wires }));
  expect(JSON.stringify(result)).not.toMatch(excludedGraphFields);
});
