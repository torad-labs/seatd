import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type { Unit } from "./authoring.ts";
import { compose, fragment } from "./fragments.ts";
import { cap, cluster, MAX_REQUESTS, on, program, type Source } from "./program.types.ts";
import { clustersForAction, verifyReactions } from "./reactions.policy.ts";

const parsed = "Parsed";
const saved = "Saved";
const siblingActions = 4;
const siblingTimeoutMs = 400;
const pipelineTimeoutMs = 300;
const WIDE_ACTIONS = 100;

interface StageBudgets {
  readonly readActions: number;
  readonly writeActions: number;
}

function stages(budgets: StageBudgets = { readActions: 1, writeActions: 3 }): { read: Unit; write: Unit } {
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
    budget: { maxActions: budgets.readActions, maxWallMs: 100 },
    rules: [on({ id: "read", when: "program.started" }, ({ request }) => request("parser.run", {}))],
  });
  const write = cluster("write", {
    seats: { writer },
    budget: { maxActions: budgets.writeActions, maxWallMs: 400 },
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

test("clusters without a program limit get the actions they declare, up to the request ceiling", () => {
  for (const [readActions, writeActions, limit] of [
    [WIDE_ACTIONS, WIDE_ACTIONS, WIDE_ACTIONS + WIDE_ACTIONS],
    [MAX_REQUESTS, WIDE_ACTIONS, MAX_REQUESTS],
  ] as const) {
    const { read, write } = stages({ readActions, writeActions });
    const source = program({ name: "job", clusters: [read, write], rules: [] });
    expect(compile("program", source).objective.contract?.limit).toBe(limit);
  }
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

function siblingClusters(longestWallMs: number): { first: Unit; second: Unit } {
  const service = cap.service("render", {
    access: "shared",
    revision: "v1",
    capacity: 1,
    queue: 1,
    io: "jsonl",
    cmd: ["render"],
    actions: {
      load: { input: {}, outcomes: { [parsed]: {} } },
      store: { input: {}, outcomes: { [saved]: {} } },
    },
  });
  const shared = service.client("shared", { use: ["load", "store"] });
  const first = cluster("first", {
    seats: {},
    clients: { shared },
    budget: { maxActions: 1, maxWallMs: longestWallMs },
    rules: [on({ id: "begin", when: "program.started" }, ({ request }) => request("shared.load", {}))],
  });
  const second = cluster("second", {
    seats: {},
    clients: { shared },
    budget: { maxActions: 1, maxWallMs: 100 },
    rules: [
      on({ id: "publish", when: parsed }, ({ request }) => request("shared.store", {})),
      on({ id: "finish", when: saved }, ({ stop }) => stop("success")),
    ],
  });
  return { first, second };
}

test("sibling rules borrow one service without consuming each other's action budgets", () => {
  const longestWallMs = 200;
  const { first, second } = siblingClusters(longestWallMs);
  const parent = cluster("parent", {
    seats: {},
    clusters: [first, second],
    budget: { maxActions: 2, maxWallMs: 200 },
    rules: [],
  });
  const plan = compile("program", parent);
  expect(clustersForAction(plan, "shared.load", "begin").map((unit) => unit.name)).toEqual([
    "first",
    "parent",
  ]);
  expect(clustersForAction(plan, "shared.store", "publish").map((unit) => unit.name)).toEqual([
    "parent",
    "second",
  ]);
  const enclosing = cluster("enclosing", {
    seats: {},
    clusters: [second],
    budget: { maxActions: 2, maxWallMs: longestWallMs },
    rules: [on({ id: "parent-load", when: "program.started" }, ({ request }) => request("shared.load", {}))],
  });
  const delegated = compile("program", enclosing);
  expect(clustersForAction(delegated, "shared.load", "parent-load").map((unit) => unit.name)).toEqual([
    "enclosing",
  ]);
  expect(clustersForAction(delegated, "shared.store", "publish").map((unit) => unit.name)).toEqual([
    "enclosing",
    "second",
  ]);
  const siblings = compile("program", program({ name: "sibling", clusters: [second, first], rules: [] }));
  expect(siblings.objective.timeoutMs).toBe(longestWallMs);
});

test("a separately reserved settlement duty is not another member work request", () => {
  const { read } = stages();
  const source = program({
    name: "close",
    clusters: [read],
    rules: [on({ id: "done", when: parsed }, ({ stop }) => stop("success"))],
  });
  const objective = compile("objective", source);
  const duty = { id: "release", action: "parser.run", after: [] };
  const plan = compile("program", source, { ...objective, duties: [duty] });
  expect(plan.objective.contract?.limit).toBe(1);
  expect(clustersForAction(plan, duty.action, duty.id)).toEqual([]);
  expect(clustersForAction(plan, duty.action, "read").map((unit) => unit.name)).toEqual(["read"]);
});

test("an outside rule spends only the root allowance on a borrowed service", () => {
  const loaded = "Loaded";
  const provider = cap.service("store", {
    access: "shared",
    revision: "v1",
    capacity: 1,
    queue: 1,
    io: "jsonl",
    cmd: ["store"],
    actions: {
      load: { input: {}, outcomes: { [loaded]: {} } },
      parse: { input: {}, outcomes: { [parsed]: {} } },
      save: { input: {}, outcomes: { [saved]: {} } },
    },
  });
  const shared = provider.client("shared", { use: ["load", "parse", "save"] });
  const budget = { maxActions: 1, maxWallMs: 200 };
  const first = cluster("first", {
    seats: {},
    clients: { shared },
    budget,
    rules: [on({ id: "parse", when: loaded }, ({ request }) => request("shared.parse", {}))],
  });
  const second = cluster("second", {
    seats: {},
    clients: { shared },
    budget,
    rules: [
      on({ id: "save", when: parsed }, ({ request }) => request("shared.save", {})),
      on({ id: "finish", when: saved }, ({ stop }) => stop("success")),
    ],
  });
  const source = program({
    name: "document",
    limit: 3,
    clusters: [first, second],
    rules: [on({ id: "load", when: "program.started" }, ({ request }) => request("shared.load", {}))],
  });
  const plan = compile("program", source);
  expect(clustersForAction(plan, "shared.load", "load")).toEqual([]);
  expect(clustersForAction(plan, "shared.parse", "parse").map((unit) => unit.name)).toEqual(["first"]);
  expect(clustersForAction(plan, "shared.save", "save").map((unit) => unit.name)).toEqual(["second"]);
});
