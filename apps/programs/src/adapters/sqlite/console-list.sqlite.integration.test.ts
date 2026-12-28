import { expect, test } from "bun:test";
import { admitPair, run } from "./_causal.ts";
import { Batches } from "./batches.sqlite.ts";
import { consoleRead } from "./console.sqlite.ts";
import { schema } from "./link-state.sqlite.ts";
import { reactions } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const endTime = 22;

test("the list finds related runs and prioritizes human menus then failures over newer work", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  store.db.run(schema);
  store.db.run(`UPDATE reaction_runs SET phase='choosing',snapshot=json_set(snapshot,'$.phase','choosing',
    '$.choice',json_object('role','host','decision','edit','context','private-input'))`);
  store.db.run(`INSERT INTO reaction_runs
    SELECT 'child',principal,'child',admission,1,1,'closed',deadline,'{"disposition":"failure"}' FROM reaction_runs`);
  store.db.run(`INSERT INTO reaction_entries VALUES ('child',1,'{"at":22}')`);
  store.db.run(`INSERT INTO reaction_runs
    SELECT 'new',principal,'new',admission,2,0,'pending',deadline,'{}' FROM reaction_runs WHERE run='child'`);
  store.db.run("INSERT INTO extension_links VALUES(?, 'left','child','private-pin','host',1,'running')", [
    run,
  ]);
  const page = consoleRead(store.db, new URLSearchParams({ q: "PaIrEd" }));
  expect(page.runs).toMatchObject([
    { id: run, children: ["child"], role: "host", decision: "edit", policyMode: "human" },
    { id: "child", parent: run, started: 1, ended: endTime, disposition: "failure" },
    { id: "new" },
  ]);
  expect(consoleRead(store.db, new URLSearchParams({ q: "child" })).runs).toHaveLength(2);
  const detail = consoleRead(store.db, new URLSearchParams({ id: run }));
  expect(detail.choice).toEqual({ role: "host", decision: "edit", policyMode: "human" });
  expect(JSON.stringify(detail)).not.toContain("private-");
});

test("the overview names relatives outside the phase filter and distinguishes human choices", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  store.db.run(schema);
  store.db.run(`UPDATE reaction_runs SET phase='choosing',
    snapshot='{"choice":{"role":"operator","decision":"confirm","context":"private-input"}}'`);
  store.db.run(`INSERT INTO reaction_runs
    SELECT 'child',principal,'child',json_set(admission,'$.plan.name','review'),1,0,'choosing',deadline,
      '{"choice":{"policyMode":"rule"}}' FROM reaction_runs`);
  store.db.run("INSERT INTO extension_links VALUES(?, 'left','child','private-pin','host',1,'running')", [
    run,
  ]);
  const query = new URLSearchParams({ overview: "1", q: "review" });
  expect(consoleRead(store.db, query)).toMatchObject({
    overview: { total: 2, needsYou: 1, running: 1 },
    runs: [
      { id: run, childNames: ["review"], children: ["child"] },
      { id: "child", parent: run, parentName: "paired" },
    ],
  });
  store.db.run(
    "UPDATE reaction_runs SET phase='closed',snapshot='{\"disposition\":\"success\"}' WHERE run=?",
    [run],
  );
  query.set("phase", "choosing");
  query.set("q", "paired");
  const result = consoleRead(store.db, query);
  expect(result).toMatchObject({
    overview: { total: 1, needsYou: 0, running: 1 },
    runs: [{ id: "child", parentName: "paired" }],
  });
  expect(JSON.stringify(result)).not.toContain("private-");
});

const pageSize = 50;
const slotCount: number = pageSize + 1;
test("a batch split across pages counts matching slots before pagination and omits subjects", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  new Batches(store).admit("work", reactions(store).admission(run).plan, {
    version: 1,
    capacity: 1,
    maxActions: slotCount,
    slots: Array.from({ length: slotCount }, (_, i) => ({ id: `item-${i}`, subject: `private-${i}` })),
  });
  const query = new URLSearchParams({ overview: "1", q: "item-" });
  const first = consoleRead(store.db, query);
  expect(first).toMatchObject({ overview: { total: slotCount, queued: slotCount }, more: true, offset: 0 });
  expect(first.runs).toHaveLength(pageSize);
  expect(JSON.stringify(first)).not.toContain("private-");
  query.set("offset", String(pageSize));
  expect(consoleRead(store.db, query)).toMatchObject({
    overview: { total: slotCount, queued: slotCount },
    runs: [{ slot: "item-0", name: "paired", batch: "work", groupTotal: slotCount }],
    more: false,
    offset: pageSize,
  });
  query.set("q", "item-0");
  expect(consoleRead(store.db, query)).toMatchObject({ overview: { total: 1 }, runs: [], more: false });
  query.set("offset", "0");
  expect(consoleRead(store.db, query)).toMatchObject({ runs: [{ groupTotal: 1 }] });
});

test("uncertain and invalidated outcomes do not inflate failures or finishes", () => {
  using store = new WorkflowStore(":memory:");
  admitPair(store, {});
  const outcomes = [
    "uncertain",
    "invalidated",
    "expired",
    "exhausted",
    "failure",
    "cancelled",
    "success",
    "graduated",
  ];
  for (const disposition of outcomes) {
    store.db.run(
      `INSERT INTO reaction_runs
      SELECT ?,principal,?,admission,1,0,'closed',deadline,json_object('disposition',?)
      FROM reaction_runs WHERE run=?`,
      [disposition, disposition, disposition, run],
    );
  }
  const query = new URLSearchParams({ overview: "1", phase: "closed" });
  expect(consoleRead(store.db, query).overview).toEqual({
    total: outcomes.length,
    needsYou: 0,
    running: 0,
    queued: 0,
    failed: 1,
    finished: 2,
    uncertain: 1,
    invalidated: 1,
    expired: 1,
    exhausted: 1,
    cancelled: 1,
  });
  query.set("q", "missing");
  expect(consoleRead(store.db, query)).toMatchObject({
    overview: { total: 0, failed: 0 },
    runs: [],
    more: false,
  });
});
