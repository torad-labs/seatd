import { expect, test } from "bun:test";
import { publishDrain } from "../adapters/host-files/drain.adapter.ts";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { inventory } from "../adapters/sqlite/drain.sqlite.ts";
import { type ArchivedRun, WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { copyForDrain } from "./drain.ts";

function seedRun(store: WorkflowStore, run: ArchivedRun): void {
  store.db.run("INSERT OR IGNORE INTO plans VALUES (?, ?)", [run.digest, JSON.stringify(run.plan)]);
  store.db.run("INSERT INTO runs VALUES (?, 1, ?, ?, ?, ?)", [
    run.id,
    run.digest,
    run.status,
    JSON.stringify(run),
    Number(run.effects.some((effect) => effect.cleanup === "required")),
  ]);
}

function legacyRun(id: string, overrides: Partial<ArchivedRun> = {}): ArchivedRun {
  return {
    id,
    digest: `digest-${id}`,
    status: "running",
    plan: { version: 1, name: id },
    effects: [{ id: `${id}:e1`, state: "intended", cleanup: "none" }],
    cases: [],
    ...overrides,
  };
}

test("drain a copy under the original graph, keep admission closed after restart and retain prior proof", () => {
  using dir = replayDirectory();
  using source = new WorkflowStore(`${dir.path}/source.sqlite`);
  const run = legacyRun("existing", {
    effects: [{ id: "e1", state: "settled", cleanup: "required", evidence: "proof" }],
  });
  seedRun(source, run);
  const path = `${dir.path}/rehearsal.sqlite`;
  {
    using copy = copyForDrain(source, path);
    expect(inventory(copy).plans).toEqual([run.digest]);
    expect(inventory(copy).blockers.map((barrier) => barrier.kind)).toEqual(["running", "cleanup"]);
    expect(() => seedRun(copy, legacyRun("other"))).toThrow("drain existing runs");
  }
  using reopened = new WorkflowStore(path);
  expect(() => seedRun(reopened, legacyRun("other"))).toThrow("drain existing runs");
  const prior = reopened.read(run.id);
  expect(prior.plan).toEqual(run.plan);
  expect(prior.effects[0]?.evidence).toBe("proof");
  expect(source.read(run.id)).toEqual(run);
});

test("missing application proof and unattended cases are reported as drain blockers", () => {
  using dir = replayDirectory();
  using source = new WorkflowStore(":memory:");
  const run = legacyRun("unclear", {
    effects: [{ id: "e1", state: "uncertain", cleanup: "settled" }],
    cases: [{ id: "c1" }],
  });
  seedRun(source, run);
  using copy = copyForDrain(source, `${dir.path}/rehearsal.sqlite`);
  expect(inventory(copy).blockers.map((barrier) => barrier.kind)).toEqual(["running", "effect", "case"]);
  expect(source.read(run.id)).toEqual(run);
});

test("a failed staging attempt leaves no visible database and cannot overwrite a completed rehearsal", () => {
  using dir = replayDirectory();
  using source = new WorkflowStore(":memory:");
  seedRun(source, legacyRun("active"));
  const destination = `${dir.path}/drain.sqlite`;
  expect(() => copyForDrain(source, ":memory:")).toThrow("persistent");
  expect(() => copyForDrain(source, "")).toThrow("persistent");
  expect(() =>
    publishDrain(destination, (path) => {
      using copy = new WorkflowStore(path);
      seedRun(copy, legacyRun("partial"));
      throw new Error("interruption");
    }),
  ).toThrow("interruption");
  using ready = copyForDrain(source, destination);
  expect(ready.list().map((row) => row.id)).toEqual(["active"]);
  expect(() => copyForDrain(source, destination)).toThrow("EEXIST");
  expect(() => seedRun(ready, legacyRun("other"))).toThrow("drain existing runs");
});
