import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { admission, run } from "./_inspection.ts";

const diskFull = /full|SQLITE_FULL/iu;
const recordBytes = 512_000;

test("SQLITE_FULL leaves the acknowledged pending revision intact across reopen", () => {
  using dir = replayDirectory();
  const path = `${dir.path}/limited.sqlite`;
  {
    using store = new WorkflowStore(path);
    const journal = new ReactionStore(store);
    journal.admit({ ...admission, plan: verifiedPlan(admission.plan) }, 1);
    const pages = store.db
      .query<{ pages: number }, []>("SELECT page_count AS pages FROM pragma_page_count")
      .get();
    if (!pages) {
      throw new Error("No page count");
    }
    store.db.run(`PRAGMA max_page_count=${String(pages.pages)}`);
    const oversized = {
      ...admission,
      run: "additional",
      launchKey: "additional",
      input: "x".repeat(recordBytes),
    };
    expect(() => journal.admit(oversized, 2)).toThrow(diskFull);
    expect(journal.list()).toEqual([run]);
  }
  using reopened = new WorkflowStore(path);
  const journal = new ReactionStore(reopened);
  expect(journal.read(run)).toMatchObject({ revision: 0, cut: { phase: "pending" } });
  expect(journal.commit(run, 0, { input: { kind: "reduce" }, at: 3 })).toMatchObject({ phase: "committed" });
  expect(journal.commit(run, 0, { input: { kind: "reduce" }, at: 4 })).toBeUndefined();
});
