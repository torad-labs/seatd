import { expect, test } from "bun:test";
import { admission, run } from "../../composition/_inspection.ts";
import { replayDirectory } from "../host-files/workflow-files.adapter.ts";
import { reactions } from "./reactions.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

test("SQLITE_FULL leaves the acknowledged pending revision intact across reopen", () => {
  using dir = replayDirectory();
  const path = dir.path + "/limited.sqlite";
  {
    using store = new WorkflowStore(path);
    const journal = reactions(store);
    journal.admit(admission, 1);
    const pages = store.db.query<{ page_count:number },[]>("PRAGMA page_count").get();
    if (!pages) throw new Error("No page count");
    store.db.run("PRAGMA max_page_count="+String(pages.page_count));
    const oversized = { ...admission, run:"additional", launchKey:"additional",input:"x".repeat(512_000) };
    expect(()=>journal.admit(oversized,2)).toThrow(/full|SQLITE_FULL/iu);
    expect(journal.list()).toEqual([run]);
  }
  using reopened = new WorkflowStore(path);
  const journal = reactions(reopened);
  expect(journal.read(run)).toMatchObject({revision:0,cut:{phase:"pending"}});
  expect(journal.commit(run,0,{input:{kind:"reduce"},at:3})).toMatchObject({phase:"committed"});
  expect(journal.commit(run,0,{input:{kind:"reduce"},at:4})).toBeUndefined();
});
