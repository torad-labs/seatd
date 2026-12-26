import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { copyForDrain, inventory } from "../adapters/sqlite/drain.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { running } from "../run/_fixtures.ts";
import { fail, fence, settle } from "../run/advance.machine.ts";
import type { Graph } from "../run/graph.types.ts";

function finishCleanup(graph: Graph): void {
  const [effect] = graph.effects;
  if (effect?.cleanup !== "required") {
    throw new Error("Expected cleanup");
  }
  effect.cleanup = "settled";
}

test("drain a copy under the original graph, keep admission closed after restart and retain prior proof", () => {
  using dir = replayDirectory();
  using source = new WorkflowStore(`${dir.path}/source.sqlite`);
  const run = running("existing");
  const [effect] = run.effects;
  if (!effect) {
    throw new Error("Missing work");
  }
  source.create(run);
  const path = `${dir.path}/rehearsal.sqlite`;
  {
    using copy = copyForDrain(source, path);
    expect(inventory(copy).plans).toEqual([run.digest]);
    expect(inventory(copy).blockers.map((barrier) => barrier.kind)).toEqual(["running", "effect"]);
    expect(() => copy.create(running("other"))).toThrow("drain existing runs");
    copy.update(run.id, (current) => {
      const claimed = fence(current, effect.id);
      settle(current, claimed, {
        at: 2,
        evidence: "proof",
        result: { outcome: "accepted", output: { value: "complete" } },
      });
    });
    expect(inventory(copy).blockers).toEqual([{ run: run.id, id: effect.id, kind: "cleanup" }]);
  }
  using reopened = new WorkflowStore(path);
  expect(() => reopened.create(running("other"))).toThrow("drain existing runs");
  reopened.update(run.id, finishCleanup);
  expect(inventory(reopened).blockers).toEqual([]);
  const prior = reopened.read(run.id);
  expect(prior.plan).toEqual(run.plan);
  expect(prior.effects[0]?.evidence).toBe("proof");
  expect(source.read(run.id)).toEqual(run);
  source.create(running("other"));
  expect(source.scheduled()).toContain("other");
});

test("missing application proof and unattended cases survive cleanup on the copy", () => {
  using dir = replayDirectory();
  using source = new WorkflowStore(":memory:");
  const run = running("unclear");
  const [effect] = run.effects;
  if (!effect) {
    throw new Error("Missing work");
  }
  source.create(run);
  using copy = copyForDrain(source, `${dir.path}/rehearsal.sqlite`);
  copy.update(run.id, (current) => {
    const claimed = fence(current, effect.id);
    fail(current, claimed, { at: 2, reason: "missing reply", isUncertain: true });
  });
  copy.update(run.id, finishCleanup);
  expect(inventory(copy).blockers.map((barrier) => barrier.kind)).toEqual(["running", "effect", "case"]);
  expect(source.read(run.id)).toEqual(run);
});
