import { expect, test } from "bun:test";
import { admitPair, binding, run } from "./_causal.ts";
import { storeDirectory } from "./_tap.ts";
import { Endpoints } from "./endpoints.sqlite.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const input = { kind: "dispatch", binding } as const;
const replacement: typeof binding = { ...binding, launch: "replacement" };

test("an interrupted dispatch can change providers, but a durable send claim cannot", () => {
  using dir = storeDirectory();
  const path = `${dir.path}/dispatch.sqlite`;
  let operation: string;
  {
    using store = new WorkflowStore(path);
    const rows = new Endpoints(store);
    admitPair(store, {});
    const journal = new ReactionStore(store);
    const request = journal.commit(run, 0, { at: 1, input: { kind: "reduce" } })?.request;
    if (!request) {
      throw new Error("Missing pending operation");
    }
    ({ operation } = request);
    store.db.run(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON reaction_entries
      BEGIN SELECT RAISE(ABORT, 'interrupted dispatch'); END`);
    expect(() => journal.commit(run, 1, { input, at: 2, serviceLaunch: binding })).toThrow(
      "interrupted dispatch",
    );
    expect(rows.serviceLaunch(run, operation)).toBeUndefined();
    // A database from before atomic claims can also contain an orphaned preflight pin.
    store.db.run("INSERT INTO service_dispatches VALUES(?,?,?)", [run, operation, JSON.stringify(binding)]);
  }
  {
    using store = new WorkflowStore(path);
    const journal = new ReactionStore(store);
    const rows = new Endpoints(store);
    expect(journal.read(run).cut.phase).toBe("committed");
    expect(journal.commit(run, 1, { input, at: 2, serviceLaunch: replacement })?.phase).toBe("sent");
    expect(rows.serviceLaunch(run, operation)).toBe(JSON.stringify(replacement));
  }
  using store = new WorkflowStore(path);
  const journal = new ReactionStore(store);
  const rows = new Endpoints(store);
  const stale = { input, at: 2, serviceLaunch: binding };
  expect(journal.commit(run, 1, stale)).toBeUndefined();
  expect(() => journal.commit(run, journal.read(run).revision, stale)).toThrow("Cannot dispatch");
  expect(rows.serviceLaunch(run, operation)).toBe(JSON.stringify(replacement));
});

test("upgrading a journal preserves only the historical prefix for unpinned agent receipts", () => {
  using dir = storeDirectory();
  const path = `${dir.path}/turns.sqlite`;
  {
    using store = new WorkflowStore(path);
    admitPair(store, {});
    const journal = new ReactionStore(store);
    journal.commit(run, 0, { at: 1, input: { kind: "reduce" } });
    expect(journal.history(run).turnThrough).toBeUndefined();
    store.db.run("DROP TABLE reaction_turn_prefix");
  }
  {
    using store = new WorkflowStore(path);
    const journal = new ReactionStore(store);
    journal.commit(run, 1, { input, at: 2 });
  }
  using reopened = new WorkflowStore(path);
  expect(new ReactionStore(reopened).history(run).turnThrough).toBe(1);
});

test("the downgrade fence and first compact entry survive or roll back together", () => {
  using dir = storeDirectory();
  const path = `${dir.path}/version.sqlite`;
  {
    using store = new WorkflowStore(path);
    admitPair(store, {});
    const journal = new ReactionStore(store);
    store.db.run(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON reaction_entries
      BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
    expect(() => journal.commit(run, 0, { input: { kind: "reduce" }, at: 1 })).toThrow("interrupted");
    expect(store.db.query("SELECT user_version AS version FROM pragma_user_version").get()).toEqual({
      version: 1,
    });
  }
  {
    using store = new WorkflowStore(path);
    const journal = new ReactionStore(store);
    expect(journal.read(run).revision).toBe(0);
    journal.commit(run, 0, { input: { kind: "reduce" }, at: 1 });
  }
  using reopened = new WorkflowStore(path);
  expect(reopened.db.query("SELECT user_version AS version FROM pragma_user_version").get()).toEqual({
    version: 2,
  });
  expect(new ReactionStore(reopened).read(run).revision).toBe(1);
});
