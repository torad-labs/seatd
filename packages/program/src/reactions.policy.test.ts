import { expect, test } from "bun:test";
import { on, program, reduce, spec } from "./program.types.ts";
import {
  type CheckObjective,
  compileProgram,
  compileReactions,
  confinedEndpoint,
  type Endpoint,
  type Subscription,
  verifyBatch,
  verifyReactions,
} from "./reactions.policy.ts";

const endpoint: Endpoint = {
  template: {
    id: "printer",
    cwd: "/jobs",
    workspace: "isolated",
    argv: ["printer", "--queue", "proof & final", ""],
    adapter: "print",
  },
  catalog: { adapter: "print", revision: "r1" },
  actions: ["submit", "inspect"],
  cleanupMs: 500,
};
const source = program({
  name: "printing",
  initial: { ready: false, file: "" },
  rules: [
    on({ id: "start", when: "program.started" }, ({ request }) => request("inspect", {})),
    on({ id: "send", when: "inspected" }, ({ choose, request, stop }) =>
      choose("ready", { yes: request("submit", { path: "file" }), no: stop("failure") }),
    ),
    on({ id: "complete", when: "printed" }, ({ stop }) => stop("success")),
  ],
  reducers: [
    reduce({ id: "remember", when: "program.started" }, { file: "subject" }),
    reduce({ id: "status", when: "inspected" }, { ready: "available" }),
  ],
});
const objective: CheckObjective = {
  action: "inspect",
  timeoutMs: 1000,
  contract: spec({
    limit: 2,
    scope: "job",
    effects: {
      inspect: { input: {}, outcomes: { inspected: { available: "boolean" } } },
      submit: { input: { path: "string" }, outcomes: { printed: {} } },
    },
    proof: "printed",
  }),
};

test("one pinned launch survives serialization, repeated verification and reordered declarations", () => {
  const goal = { ...objective, endpoint };
  const plan = compileProgram({ ...source, endpoint }, goal);
  expect(plan.version).toBe(2);
  expect(plan.endpoint).toEqual({ ...endpoint, actions: ["inspect", "submit"] });
  expect(plan.endpoint?.template.argv).toEqual(endpoint.template.argv);
  const restored = verifyReactions(JSON.parse(JSON.stringify(plan)), goal);
  expect(verifyReactions(restored, restored.objective)).toEqual(plan);
  expect(compileProgram({ ...source, rules: source.rules.toReversed() }, restored.objective)).toEqual(plan);
});

test("all plans share unified version 2; changing the endpoint or version requires a rebuild", () => {
  const goal = { ...objective, endpoint };
  const plain = compileProgram(source, objective);
  const managed = compileProgram(source, goal);
  expect(plain.version).toBe(2);
  expect(managed.version).toBe(2);
  expect(verifyReactions(plain, objective)).toEqual(plain);
  expect(() => verifyReactions(plain, goal)).toThrow("rebuild");
  expect(() => verifyReactions(managed, objective)).toThrow("rebuild");
  expect(() => verifyReactions({ ...plain, endpoint }, objective)).toThrow("rebuild");
  expect(() => verifyReactions({ ...managed, version: 3 }, goal)).toThrow("rebuild");
  expect(() => verifyReactions({ ...managed, version: 4 }, goal)).toThrow("rebuild");
  expect(() => compileProgram({ ...source, endpoint }, objective)).toThrow("objective");
});

test("the objective pins executable, catalog and cleanup even if the plan is rewritten consistently", () => {
  const goal = { ...objective, endpoint };
  for (const changed of [
    { ...endpoint, template: { ...endpoint.template, argv: ["other"] } },
    { ...endpoint, catalog: { ...endpoint.catalog, revision: "r2" } },
    { ...endpoint, cleanupMs: 501 },
  ]) {
    const rewritten = compileProgram(source, { ...objective, endpoint: changed });
    expect(() => verifyReactions(rewritten, goal)).toThrow("objective");
  }
});

test("reject malformed launches, unbounded cleanup and missing or excess action authority", () => {
  for (const patch of [
    { template: { ...endpoint.template, argv: [] } },
    { template: { ...endpoint.template, argv: ["printer", "bad\0arg"] } },
    { template: { ...endpoint.template, cwd: "" } },
    { template: { ...endpoint.template, cwd: "jobs" } },
    { catalog: { ...endpoint.catalog, adapter: "other" } },
    { catalog: { ...endpoint.catalog, revision: "" } },
    { actions: ["inspect"] },
    { actions: ["inspect", "submit", "submit"] },
    { actions: ["inspect", "submit", "reset"] },
    { cleanupMs: 0 },
    { cleanupMs: Number.MAX_SAFE_INTEGER },
  ]) {
    expect(() => compileProgram(source, { ...objective, endpoint: { ...endpoint, ...patch } })).toThrow(
      "endpoint",
    );
  }
});

function checkRules(action: string): Subscription[] {
  return [
    { id: "start", when: "program.started", intent: action },
    { id: "ok", when: "check.passed", intent: "success" },
    { id: "bad", when: "check.failed", intent: "failure" },
    { id: "lost", when: "check.unknown", intent: "uncertain" },
    { id: "late", when: "check.expired", intent: "expired" },
  ];
}

test("cleanup duties also need action coverage; ordinary requests cannot claim control actions", () => {
  const duties = [{ id: "receipt", action: "archive", after: [] }];
  expect(() => compileProgram(source, { ...objective, duties, endpoint })).toThrow("archive");
  for (const action of ["interrupt", "program.cancel"]) {
    const goal = { action, timeoutMs: 1000, endpoint: { ...endpoint, actions: [action] } };
    expect(() => compileReactions("control", checkRules(action), { objective: goal })).toThrow("reserved");
  }
  const wrongPayload = program({
    name: "bad-literal",
    initial: {},
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) =>
        request("submit", {}, { payload: { path: { op: "lit", value: 42 } } }),
      ),
      on({ id: "skip", when: "inspected" }, ({ stop }) => stop("failure")),
      on({ id: "done", when: "printed" }, ({ stop }) => stop("success")),
    ],
  });
  expect(() => compileProgram(wrongPayload, { ...objective, action: "submit" })).toThrow(
    "invalid request payload path",
  );
});

test("reserve the full contract for every slot, not just concurrent slots", () => {
  const plan = compileProgram(source, { ...objective, endpoint });
  const batch = {
    version: 1 as const,
    capacity: 1,
    maxActions: 4,
    slots: [
      { id: "first", subject: "draft" },
      { id: "second", subject: "final" },
    ],
  };
  expect(verifyBatch(plan, batch)).toEqual(batch);
  expect(() => verifyBatch(plan, { ...batch, maxActions: 3 })).toThrow("4 actions");
});

test("module size is bounded in bytes at authoring and when reading external plans", () => {
  const limit = 32_768;
  const input = { id: "convert", bytes: new Uint8Array(limit), cleanupMs: 10 };
  const endpointAtLimit = confinedEndpoint(input);
  const transform = { action: "transform", timeoutMs: 100 };
  const goal = { ...transform, endpoint: endpointAtLimit };
  const plan = compileReactions("convert", checkRules(transform.action), { objective: goal });
  expect(verifyReactions(plan, plan.objective)).toEqual(plan);
  for (const size of [0, limit + 1]) {
    const moduleBytes = new Uint8Array(size);
    expect(() => confinedEndpoint({ ...input, bytes: moduleBytes })).toThrow();
    const confinement = {
      provider: "wasm-v1",
      hex: moduleBytes.toHex(),
      digest: Bun.CryptoHasher.hash("sha256", moduleBytes, "hex"),
    } as const;
    const altered = { ...endpointAtLimit, confinement };
    const changed = { ...transform, endpoint: altered };
    const proposal = { ...plan, objective: changed, endpoint: altered };
    expect(() => verifyReactions(proposal, changed)).toThrow();
  }
});
