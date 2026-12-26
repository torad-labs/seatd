import { expect, test } from "bun:test";
import { on } from "./program.types.ts";
import {
  type CheckObjective,
  compileProgram,
  compileReactions,
  confinedEndpoint,
  type Endpoint,
  type Extension,
  type ExtensionPort,
  linkCost,
  type ReactionPlan,
  type Subscription,
  verifyBatch,
  verifyLink,
  verifyReactions,
} from "./reactions.policy.ts";

function endpoint(id: string, actions: string[]): Endpoint {
  return {
    template: { id, cwd: "/books", workspace: "isolated", argv: [id], adapter: "library" },
    catalog: { adapter: "library", revision: "r1" },
    actions,
    cleanupMs: 10,
  };
}

const leaf: CheckObjective = {
  action: "scan",
  timeoutMs: 100,
  endpoint: endpoint("scanner", ["scan", "archive"]),
  criterion: { fields: ["legible"], limit: 2 },
  duties: [{ id: "save", action: "archive", after: [] }],
};
const port: ExtensionPort = {
  id: "page",
  child: leaf,
  actions: ["scan", "archive"],
  successor: "editor",
  reserveMs: 20,
};
const extension: Extension = {
  maxActions: 3,
  maxChildren: 1,
  maxDepth: 1,
  maxProposals: 1,
  ports: [port],
};
const page = { id: "page", producer: "page", generation: 1, after: [] };
const goal: CheckObjective = {
  action: "inspect",
  timeoutMs: 130,
  endpoint: endpoint("reader", ["inspect"]),
  requires: [page],
  extension,
};

function compile(objective: CheckObjective): ReactionPlan {
  const rules: Subscription[] = [
    { id: "open", when: "program.started", intent: objective.action },
    { id: "pass", when: "check.passed", intent: "success" },
    { id: "fail", when: "check.failed", intent: "failure" },
    { id: "lost", when: "check.unknown", intent: "uncertain" },
    { id: "late", when: "check.expired", intent: "expired" },
  ];
  return compileReactions("books", rules, { objective });
}

function attach(candidate: ExtensionPort): ReactionPlan {
  return compile({ ...goal, extension: { ...extension, ports: [candidate] } });
}

test("one pinned attachment survives serialization and redelivery, but cannot become a batch", () => {
  const parent = compile(goal);
  const child = compile(leaf);
  const attachedVersion = 4;
  const managedVersion = 3;
  const cost = 3;
  expect(parent.version).toBe(attachedVersion);
  expect(child.version).toBe(managedVersion);
  expect(linkCost(parent)).toBe(1);
  expect(linkCost(child)).toBe(cost);
  const restored = verifyReactions(JSON.parse(JSON.stringify(parent)), goal);
  expect(verifyLink(restored, "page", JSON.parse(JSON.stringify(child)))).toEqual(child);
  expect(verifyLink(restored, "page", child)).toEqual(child);
  expect(() => verifyBatch(parent, {})).toThrow("version 3");
  expect(() => verifyLink(restored, "cover", child)).toThrow();
  expect(() => verifyReactions({ ...parent, version: 3 }, goal)).toThrow();
  expect(() => verifyReactions(parent, leaf)).toThrow();
});

test("a recompiled child cannot choose its own launch, limits or checker", () => {
  const parent = compile(goal);
  for (const changed of [
    { timeoutMs: 90 },
    { endpoint: endpoint("another", ["scan", "archive"]) },
    { criterion: { fields: ["exists"], limit: 1 } },
  ]) {
    expect(() => verifyLink(parent, "page", compile({ ...leaf, ...changed }))).toThrow();
  }
  const child = compile(leaf);
  expect(() => verifyLink(parent, "page", { ...child, callback: () => true })).toThrow();
  expect(() => verifyLink(parent, "page", { ...child, subject: "another" })).toThrow();
});

test("every wait needs a bounded matching child and a managed parent", () => {
  for (const requires of [
    [],
    [{ ...page, generation: 2 }],
    [{ ...page, producer: "outside" }],
    [{ ...page, after: ["page"] }],
    [page, { ...page, id: "cover" }],
  ]) {
    expect(() => compile({ ...goal, requires })).toThrow();
  }
  const { endpoint: _endpoint, ...plain } = goal;
  expect(() => compile(plain)).toThrow();
  expect(() => attach({ ...port, child: { ...leaf, requires: [page] } })).toThrow("bounded producer");
  const recursive: ExtensionPort[] = [];
  recursive.push({ ...port, child: { ...goal, extension: { ...extension, ports: recursive } } });
  expect(() => compile({ ...goal, extension: { ...extension, ports: recursive } })).toThrow("acyclic");
});

test("refuse unauthorized settlement, malformed roles, overrides and insufficient time", () => {
  for (const patch of [
    { actions: ["scan"] },
    { actions: [...port.actions, "interrupt"] },
    { actions: [...port.actions, "scan"] },
    { successor: "host" },
    { successor: "../role" },
    { reserveMs: 0 },
    { reserveMs: 21 },
    { script: "run" },
    { child: { ...leaf, input: "unrelated" } },
    { child: { action: "scan", timeoutMs: 100 } },
  ]) {
    expect(() => attach({ ...port, ...patch })).toThrow();
  }
});

const nested: Extension = {
  maxProposals: 2,
  maxChildren: 2,
  maxActions: 4,
  maxDepth: 2,
  ports: [{ ...port, actions: ["inspect", ...port.actions], child: goal }],
};
const outer: CheckObjective = { ...goal, timeoutMs: 160, extension: nested };

test("nested scopes inherit authority and debit every ancestor including cleanup and settlement", () => {
  const root = compile(outer);
  const middle = verifyLink(root, "page", compile(goal));
  expect(verifyLink(middle, "page", compile(leaf))).toEqual(compile(leaf));
  for (const patch of [
    { maxChildren: 1 },
    { maxDepth: 1 },
    { maxActions: 3 },
    { maxProposals: 1 },
    { maxActions: Number.POSITIVE_INFINITY },
    { maxDepth: 2.5 },
    { maxChildren: Number.MAX_SAFE_INTEGER + 1 },
    { ports: [{ ...port, actions: ["inspect"], child: goal }] },
  ]) {
    expect(() => compile({ ...outer, extension: { ...nested, ...patch } })).toThrow();
  }
});

test("sibling reservations add up; evidence dependencies, not declaration order, determine readiness", () => {
  const cover = { ...page, id: "cover", producer: "cover", after: ["page"] };
  const ports = [port, { ...port, id: "cover" }];
  const limits = { ...nested, ports, maxActions: 6, maxDepth: 1 };
  const objective = { ...goal, requires: [cover, page], extension: limits };
  const plan = compile(objective);
  expect(compile({ ...objective, extension: { ...limits, ports: ports.toReversed() } })).toEqual(plan);
  expect(() => compile({ ...objective, extension: { ...limits, maxActions: 5 } })).toThrow("budget");
  expect(() => compile({ ...objective, requires: [cover, { ...page, after: ["cover"] }] })).toThrow(
    "Closed evidence wait",
  );
});

test("a custom controller must still obtain the pinned proof and cannot inject executable overrides", () => {
  const objective = {
    ...goal,
    contract: {
      scope: "book",
      limit: 1,
      effects: { inspect: { input: {}, outcomes: { inspected: {} } } },
      proof: "inspected",
    },
  };
  const start = on({ id: "open", when: "program.started" }, ({ request }) => request("inspect", {}));
  const done = on({ id: "accepted", when: "inspected" }, ({ stop }) => stop("success"));
  const source = { name: "catalog", initial: {}, rules: [start, done], reducers: [] };
  const parent = compileProgram(source, objective);
  expect(verifyReactions(parent, objective)).toEqual(parent);
  const ports = [{ ...port, actions: ["inspect", ...port.actions], child: objective }];
  const root = compile({ ...outer, extension: { ...nested, ports } });
  expect(verifyLink(root, "page", parent)).toEqual(parent);
  const forged = { ...start, callback: "run" };
  expect(() => compileProgram({ ...source, rules: [forged, done] }, objective)).toThrow();
  expect(() => compileProgram({ ...source, rules: [start] }, objective)).toThrow("missing resolution");
});

test("attachment admission cannot discard a child policy or bypass a parent prohibition", () => {
  const policy = {
    rule: "open",
    role: "editor",
    checkpoint: "v1",
    visible: [],
    limit: 1,
    mode: "control" as const,
  };
  expect(() => attach({ ...port, child: { ...leaf, policy } })).toThrow("attachment fields");
  const routes = [{ action: "archive", forbid: true as const }];
  expect(() => attach({ ...port, child: { ...leaf, routes } })).toThrow("attachment fields");
  expect(() => compile({ ...goal, routes: [{ action: "inspect", forbid: true }] })).toThrow("standalone");
});

const transform = { action: "transform", timeoutMs: 100 };
const bytes = new TextEncoder().encode("hello");
const pinned = confinedEndpoint({ id: "convert", bytes, cleanupMs: 10 });
const confinedGoal: CheckObjective = { ...transform, endpoint: pinned };

test("the compiler pins opaque module bytes independently of a mutable authoring buffer", () => {
  const buffer = bytes.slice();
  const candidate = confinedEndpoint({ id: "convert", bytes: buffer, cleanupMs: 10 });
  buffer.fill(0);
  const plan = compile({ ...transform, endpoint: candidate });
  const confinedVersion = 6;
  expect(plan.version).toBe(confinedVersion);
  expect(plan.endpoint?.confinement).toEqual({
    provider: "wasm-v1",
    hex: "68656c6c6f",
    digest: new Bun.SHA256().update("hello").digest("hex"),
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), confinedGoal)).toEqual(plan);
  expect(() => verifyReactions({ ...plan, version: 3 }, confinedGoal)).toThrow();
  expect(() => verifyBatch(plan, {})).toThrow("version 3");
});

test("only the declared transform can return to its managed parent", () => {
  const parent = attach({ ...port, child: confinedGoal, actions: ["transform"] });
  const child = compile(confinedGoal);
  const restored = verifyReactions(JSON.parse(JSON.stringify(parent)), parent.objective);
  expect(verifyLink(restored, port.id, JSON.parse(JSON.stringify(child)))).toEqual(child);
  expect(verifyLink(restored, port.id, child)).toEqual(child);
  for (const altered of [
    confinedEndpoint({ id: "other", bytes, cleanupMs: 10 }),
    confinedEndpoint({ id: "convert", bytes: bytes.slice(1), cleanupMs: 10 }),
    endpoint("convert", ["transform"]),
  ]) {
    const proposal = compile({ ...transform, endpoint: altered });
    expect(() => verifyLink(restored, port.id, proposal)).toThrow();
  }
  expect(() => attach({ ...port, child: confinedGoal })).toThrow();
});

test("module pins and launch sentinels cannot be repurposed as native endpoints", () => {
  const { template, catalog, cleanupMs, actions, confinement } = pinned;
  const stripped = { template, catalog, cleanupMs, actions };
  const native = endpoint("convert", ["transform"]);
  for (const candidate of [
    stripped,
    { ...native, template: { ...native.template, argv: template.argv } },
    { ...stripped, template: { ...template, argv: ["convert"] } },
    { ...pinned, template: { ...template, argv: ["convert"] } },
    { ...pinned, template: { ...template, workspace: "shared" } },
    { ...pinned, catalog: { ...catalog, revision: "2" } },
    { ...pinned, actions: ["transform", "publish"] },
    { ...pinned, confinement: { ...confinement, provider: "native" } },
    { ...pinned, confinement: { ...confinement, hex: "68656C6C6F" } },
    { ...pinned, confinement: { ...confinement, hex: "00" } },
    { ...pinned, confinement: { ...confinement, digest: "wrong" } },
  ]) {
    const supplied: Endpoint = JSON.parse(JSON.stringify(candidate));
    expect(() => compile({ ...transform, endpoint: supplied })).toThrow();
  }
});

test("confined objectives have one operation and no independent decision or proof", () => {
  for (const extra of [
    { action: "inspect" },
    { criterion: { fields: ["legible"], limit: 1 } },
    { requires: [] },
    { duties: [] },
    { routes: [] },
    { extension },
    { contract: { scope: "module", limit: 1, effects: {}, proof: "verified" } },
  ]) {
    expect(() => compile({ ...confinedGoal, ...extra })).toThrow();
  }
});
