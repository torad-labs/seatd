import { expect, test } from "bun:test";
import { admitPair, run } from "./_causal.ts";
import { consoleRead } from "./console.sqlite.ts";
import { schema } from "./link-state.sqlite.ts";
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
