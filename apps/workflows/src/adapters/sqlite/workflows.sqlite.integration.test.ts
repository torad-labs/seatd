import { expect, test } from "bun:test";
import { type ArchivedRun, WorkflowStore } from "./workflows.sqlite.ts";

test("WorkflowStore inspects historical archived runs and tracks removed endings", () => {
  const dir = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-wf.XXXXXX"]).stdout.toString().trim();
  if (dir === "") {
    throw new Error("missing temp directory");
  }
  const path = `${dir}/workflows.sqlite`;
  const archived: ArchivedRun = {
    id: "legacy-1",
    digest: "sha256-legacy",
    status: "end",
    plan: { version: 1, name: "legacy" },
    effects: [{ id: "e1", state: "settled", cleanup: "settled", evidence: "proof" }],
    cases: [],
  };
  try {
    {
      using store = new WorkflowStore(path);
      store.db.run("INSERT INTO plans VALUES (?, ?)", [archived.digest, JSON.stringify(archived.plan)]);
      store.db.run("INSERT INTO runs VALUES (?, 1, ?, ?, ?, 0)", [
        archived.id,
        archived.digest,
        archived.status,
        JSON.stringify(archived),
      ]);
      const endedAt = 1000;
      store.db.run("INSERT INTO endings VALUES (?, ?)", ["removed-run", endedAt]);
    }
    using reopened = new WorkflowStore(path);
    expect(reopened.list()).toEqual([
      { id: "legacy-1", status: "end", revision: 1, digest: "sha256-legacy" },
    ]);
    expect(reopened.read("legacy-1")).toEqual(archived);
    expect(reopened.isRemoved("removed-run")).toBe(true);
    expect(reopened.isRemoved("legacy-1")).toBe(false);
    expect(() => reopened.read("missing")).toThrow("unknown workflow run");
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", dir]);
  }
});
