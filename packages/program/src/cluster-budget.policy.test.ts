import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type { Unit } from "./authoring.ts";
import { compose, fragment } from "./fragments.ts";
import { cap, cluster, on, program, type Source } from "./program.types.ts";
import { clustersForAction, verifyReactions } from "./reactions.policy.ts";

const parsed = "Parsed";
const saved = "Saved";
const siblingActions = 4;
const siblingTimeoutMs = 500;
const pipelineTimeoutMs = 300;

function stages(): { read: Unit; write: Unit } {
  const parser = cap.program("parser", {
    cmd: ["parse"],
    io: "jsonl",
    actions: { run: { input: {}, outcomes: { [parsed]: {} } } },
  });
  const writer = cap.program("writer", {
    cmd: ["write"],
    io: "jsonl",
    actions: { run: { input: {}, outcomes: { [saved]: {} } } },
  });
  const read = cluster("read", {
    seats: { parser },
    budget: { maxActions: 1, maxWallMs: 100 },
    rules: [on({ id: "read", when: "program.started" }, ({ request }) => request("parser.run", {}))],
  });
  const write = cluster("write", {
    seats: { writer },
    budget: { maxActions: 3, maxWallMs: 400 },
    rules: [
      on({ id: "store", when: parsed }, ({ request }) => request("writer.run", {})),
      on({ id: "done", when: saved }, ({ stop }) => stop("success")),
    ],
  });
  return { read, write };
}

test("sibling declarations have one deterministic root budget and separate member limits", () => {
  const { read, write } = stages();
  const first = program({ name: "job", clusters: [read, write], rules: [] });
  const second = program({ name: "job", clusters: [write, read], rules: [] });
  const plan = compile("program", first);
  expect(plan.objective.contract?.limit).toBe(siblingActions);
  expect(plan.objective.timeoutMs).toBe(siblingTimeoutMs);
  expect(compile("program", second)).toEqual(plan);
  expect(clustersForAction(plan, "parser.run").map((unit) => unit.name)).toEqual(["read"]);
  expect(clustersForAction(plan, "writer.run").map((unit) => unit.name)).toEqual(["write"]);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
});

test("a nested unit cannot mint budget, escape its parent or spend a sibling's allowance", () => {
  const { read, write } = stages();
  const group = cluster("pipeline", {
    seats: {},
    clusters: [read, write],
    budget: { maxActions: 2, maxWallMs: 300 },
    rules: [],
  });
  const nested = program({ name: "nested", clusters: [group], rules: [] });
  const scoped = compose("task", [fragment("stage", nested)], { terminals: ["stage"] });
  const plan = compile("program", scoped);
  expect(plan.objective.contract?.limit).toBe(2);
  expect(plan.objective.timeoutMs).toBe(pipelineTimeoutMs);
  expect(clustersForAction(plan, "writer.run", "stage.store").map((unit) => unit.name)).toEqual([
    "pipeline",
    "write",
  ]);
  expect(clustersForAction(plan, "outside", "stage.read").map((unit) => unit.name)).toEqual([
    "pipeline",
    "read",
  ]);
  const narrow: Source = {
    ...scoped,
    limit: 9,
    timeoutMs: 900,
    clusters:
      scoped.clusters?.map((unit) => {
        if (unit.name === "pipeline") {
          return { ...unit, budget: { ...unit.budget, maxActions: 1 } };
        }
        return unit;
      }) ?? [],
  };
  expect(() => compile("program", narrow)).toThrow(
    "CLUSTER_BUDGET: stage.store → writer.run exceeds pipeline",
  );
  const erased = { ...plan, clusters: plan.clusters?.filter((unit) => unit.name !== "pipeline") };
  expect(() => verifyReactions(erased, plan.objective)).toThrow("changed");
});

test("cyclic membership and a forged child reference fail before issuing work", () => {
  const { read, write } = stages();
  const source = program({ name: "job", clusters: [read, write], rules: [], limit: 3, timeoutMs: 500 });
  expect(() =>
    compile("program", { ...source, clusters: [{ ...read.spec, children: ["missing"] }, write.spec] }),
  ).toThrow("invalid nested cluster");
  expect(() =>
    compile("program", { ...source, clusters: [{ ...read.spec, children: ["read"] }, write.spec] }),
  ).toThrow("Cyclic nested clusters");
});
