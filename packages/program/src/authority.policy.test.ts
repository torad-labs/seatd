import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { routeAction } from "./authority.policy.ts";
import { type Effect, on, program, type Route, reduce, spec } from "./program.types.ts";
import {
  type CheckObjective,
  compileProgram,
  type Endpoint,
  type Policy,
  verifyBatch,
  verifyReactions,
} from "./reactions.policy.ts";

const source = program({
  name: "documents",
  initial: { duplex: false, title: "" },
  rules: [
    on({ id: "begin", when: "program.started" }, ({ request }) => request("scan", {})),
    on({ id: "format", when: "scanned" }, ({ request, choose }) =>
      choose("duplex", { yes: request("fold", {}), no: request("bind", {}) }),
    ),
    on({ id: "finishFold", when: "folded" }, ({ request }) => request("print", {})),
    on({ id: "finishBook", when: "bound" }, ({ request }) => request("print", {})),
    on({ id: "done", when: "printed" }, ({ stop }) => stop("success")),
  ],
  reducers: [
    reduce({ id: "document", when: "program.started" }, { title: "subject" }),
    reduce({ id: "paper", when: "scanned" }, { duplex: "both" }),
  ],
});
const contract = spec({
  scope: "document",
  limit: 3,
  proof: "printed",
  effects: {
    scan: { input: {}, outcomes: { scanned: { both: "boolean" } } },
    fold: { input: {}, outcomes: { folded: {} } },
    bind: { input: {}, outcomes: { bound: {} } },
    print: { input: {}, outcomes: { printed: {} } },
  },
});
const endpoint: Endpoint = {
  template: { id: "shop", cwd: "/jobs", workspace: "isolated", argv: ["shop"], adapter: "shop" },
  catalog: { adapter: "shop", revision: "v1" },
  actions: ["scan", "fold", "bind", "print"],
  cleanupMs: 100,
};
const policy: Policy = {
  rule: "format",
  role: "editor",
  checkpoint: "layout-v1",
  visible: ["duplex"],
  limit: 1,
  mode: "control",
};
const objective: CheckObjective = { action: "scan", timeoutMs: 1000, contract };
const version = 2;
const invalidChoice = /choice|undeclared/u;
const invalidRedirect = /Cyclic|proof|Incompatible/u;

test("the launch authorizes one pinned choice and no additional visibility", () => {
  const goal = { ...objective, policy };
  const plan = compileProgram(source, goal);
  expect(plan.version).toBe(version);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), goal)).toEqual(plan);
  expect(() => verifyReactions(plan, objective)).toThrow("objective");
  const widened = { ...goal, policy: { ...policy, visible: ["title"] } };
  expect(() => verifyReactions(compileProgram(source, widened), goal)).toThrow("objective");
  const shadow = { ...goal, policy: { ...policy, mode: "shadow" as const }, endpoint };
  const managed = compileProgram(source, shadow);
  expect(verifyReactions(managed, shadow)).toEqual(managed);
  expect(() => verifyReactions(managed, { ...goal, endpoint })).toThrow("objective");
  expect(
    verifyBatch(managed, {
      version: 1,
      capacity: 1,
      maxActions: 3,
      slots: [{ id: "doc-1", subject: "draft" }],
    }),
  ).toMatchObject({ version: 1, capacity: 1 });
});

test("refuse invalid policy principals, context, budgets and non-choice rules", () => {
  for (const change of [
    { role: "host" },
    { role: "another/role" },
    { role: "seat" },
    { checkpoint: "" },
    { limit: 0 },
    { limit: Number.POSITIVE_INFINITY },
    { visible: ["missing"] },
    { visible: ["duplex", "duplex"] },
    { rule: "done" },
    { rule: "paper" },
  ]) {
    expect(() => compileProgram(source, { ...objective, policy: { ...policy, ...change } })).toThrow();
  }
});

test("the policy cannot opt out of a request or supply an undeclared alternative", () => {
  const goal = { ...objective, policy };
  const rules = source.rules.filter((rule) => rule.id !== "format");
  const signature = { id: "format", when: "scanned" };
  for (const alternative of [
    on(signature, ({ choose, request, stop }) =>
      choose("duplex", { yes: request("fold", {}), no: stop("failure") }),
    ),
    on(signature, ({ choose, request }) =>
      choose("duplex", { yes: request("fold", {}), no: request("erase", {}) }),
    ),
  ]) {
    const reachable = rules.filter((rule) => rule.id !== "finishBook");
    const effects = Object.fromEntries(Object.entries(contract.effects).filter(([key]) => key !== "bind"));
    const reduced = { ...goal, contract: { ...contract, effects } };
    expect(() => compileProgram({ ...source, rules: [...reachable, alternative] }, reduced)).toThrow(
      invalidChoice,
    );
  }
});

const alias: Effect = { input: {}, outcomes: { folded: {} } };
const routed: CheckObjective & { routes: readonly [Route, Route] } = {
  ...objective,
  contract: { ...contract, effects: { ...contract.effects, preview: alias } },
  endpoint: { ...endpoint, actions: [...endpoint.actions, "preview"] },
  routes: [
    { action: "fold", redirect: "preview" },
    { action: "bind", forbid: true },
  ] as const,
};

test("a host binding can substitute a compatible intermediate action but never a proof", () => {
  const plan = compileProgram({ ...source, endpoint }, routed);
  expect(plan.version).toBe(version);
  expect(verifyReactions(plan, routed)).toEqual(plan);
  expect(routeAction(plan.objective, "fold")).toBe("preview");
  expect(routeAction(plan.objective, "bind")).toBeUndefined();
  expect(routeAction(plan.objective, "print")).toBe("print");
  expect(() => compileProgram(source, { ...routed, endpoint })).toThrow("preview");
  expect(() => verifyReactions(plan, { ...routed, routes: [routed.routes[0]] })).toThrow("objective");
});

test("a prohibition wins at either end of the redirect regardless of order", () => {
  for (const action of ["fold", "preview"]) {
    const routes = [routed.routes[0], { action, forbid: true as const }];
    const plan = compileProgram(source, { ...routed, routes });
    expect(routeAction(plan.objective, "fold")).toBeUndefined();
    expect(compileProgram(source, { ...routed, routes: routes.toReversed() })).toEqual(plan);
  }
});

test("reject cycles, proof swaps, unmatched contracts and undeclared destinations", () => {
  for (const redirect of ["fold", "print", "bind", "unknown"]) {
    const routes = [...routed.routes, { action: "preview", redirect }];
    expect(() => compileProgram(source, { ...routed, routes })).toThrow(invalidRedirect);
  }
  const routes = [...routed.routes, { action: "print", redirect: "preview" }];
  expect(() => compileProgram(source, { ...routed, routes })).toThrow("proof");
  const duty: CheckObjective = { ...routed, duties: [{ id: "record", action: "preview", after: [] }] };
  expect(() => compileProgram(source, duty)).toThrow("proof");
});

test("a mandatory settlement operation must remain available under the caller policy", () => {
  const required = { ...objective, duties: [{ id: "deliver", action: "archive", after: [] }] };
  const plan = compile("program", source, required);
  expect(verifyReactions(plan, required)).toEqual(plan);
  const forbidden = { ...required, routes: [{ action: "archive", forbid: true as const }] };
  expect(() => compile("program", source, forbidden)).toThrow("archive: forbidden settlement duty");
  expect(() => verifyReactions({ ...plan, objective: forbidden }, forbidden)).toThrow(
    "forbidden settlement duty",
  );
});

test("a caller cannot omit or retarget a declared redirect, even when both destinations are compatible", () => {
  const [redirect] = routed.routes;
  const declared = { ...source, routes: [redirect] };
  const missing = { ...routed, routes: [] };
  expect(() => compile("program", declared, missing)).toThrow("omits declared redirect");
  expect(() =>
    compile("program", declared, { ...routed, routes: [{ action: "fold", intercept: "other" }] }),
  ).toThrow("omits declared redirect");
  const matching = compile("program", declared, {
    ...routed,
    routes: [{ action: "fold", intercept: "preview" }],
  });
  expect(routeAction(matching.objective, "fold")).toBe("preview");
  expect(() =>
    compile("program", { ...source, routes: [{ action: "fold", intercept: "preview" }] }, missing),
  ).toThrow("omits declared redirect");
});
