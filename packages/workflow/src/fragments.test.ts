import { expect, test } from "bun:test";
import { compose, effectPort, type Fragment, fragment } from "./fragments.ts";
import { type CheckObjective, type Endpoint, on, reduce, type Source } from "./program.types.ts";
import { compileProgram, verifyReactions } from "./reactions.policy.ts";

const effects = {
  inspect: { input: { path: "string" }, outcomes: { inspected: { open: "boolean", ref: "string" } } },
  pack: { input: { file: "string" }, outcomes: { packed: {} } },
} as const;
const inspect = effectPort("inspect", effects.inspect);
const pack = effectPort("pack", effects.pack);
const inspected = inspect.result("inspected");
const objective: CheckObjective = {
  action: "inspect",
  timeoutMs: 1000,
  contract: { effects, scope: "shipment", limit: 2, proof: "packed" },
};

const start: Source = {
  name: "open",
  initial: { file: "" },
  rules: [{ id: "send", when: "program.started", intent: inspect.request({ path: "file" }) }],
  reducers: [reduce({ id: "remember", when: "program.started" }, { file: "subject" })],
};
const finish: Source = {
  name: "seal",
  initial: { file: "", ready: false },
  rules: [
    on({ id: "send", when: inspected.when }, ({ choose, stop }) =>
      choose("ready", { yes: pack.request({ file: "file" }), no: stop("failure") }),
    ),
    on({ id: "done", when: pack.result("packed").when }, ({ stop }) => stop("success")),
  ],
  reducers: [inspected.reduce("remember", { ready: "open", file: "ref" })],
};

function shipment(): Fragment[] {
  return [fragment("first", start), fragment("second", finish)];
}

test("wrapping scopes every private reference but preserves public wires and independent verification", () => {
  const inner = compose("inner", shipment(), { terminals: ["second"] });
  const source = compose("outer", [fragment("box", inner)], { terminals: ["box"] });
  const plan = compileProgram(source, objective);
  expect(plan.initial).toEqual({ "box.first.file": "", "box.second.file": "", "box.second.ready": false });
  expect(plan.reducers?.inspected).toEqual({
    id: "box.second.remember",
    when: "inspected",
    patch: { "box.second.file": "ref", "box.second.ready": "open" },
  });
  expect(plan.bank.inspected).toEqual({
    id: "box.second.send",
    when: "inspected",
    intent: {
      kind: "choose",
      field: "box.second.ready",
      yes: { kind: "request", action: "pack", reads: { file: "box.second.file" } },
      no: { kind: "stop", disposition: "failure" },
    },
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), objective)).toEqual(plan);
});

test("reordering declarations leaves the serialized source unchanged", () => {
  const reversed = { ...finish, initial: { ready: false, file: "" }, rules: finish.rules.toReversed() };
  const parts = [fragment("second", reversed), fragment("first", start)];
  expect(JSON.stringify(compose("job", parts, { terminals: ["second"] }))).toBe(
    JSON.stringify(compose("job", shipment(), { terminals: ["second"] })),
  );
});

test("two instances of a factory have isolated state even with the same local keys", () => {
  function stage(instance: string, when: string): Fragment {
    return fragment(instance, {
      name: "step",
      initial: { local: "" },
      reducers: [reduce({ id: "remember", when }, { local: "ref" })],
      rules: [{ id: "send", when, intent: pack.request({ file: "local" }) }],
    });
  }
  const combined = compose("pair", [stage("a", "left"), stage("b", "right")]);
  expect(combined.initial).toEqual({ "a.local": "", "b.local": "" });
  expect(combined.rules.map((rule) => rule.intent)).toEqual([
    pack.request({ file: "a.local" }),
    pack.request({ file: "b.local" }),
  ]);
});

test("reject duplicate namespaces, controller and reducer owners, and reused rule IDs", () => {
  const first = fragment("first", start);
  expect(() => compose("job", [first, first])).toThrow("instance");
  expect(() => compose("job", [first, fragment("first.child", finish)])).toThrow("Overlapping");
  expect(() => compose("job", [first, fragment("other", start)])).toThrow("event owner");
  const writer = fragment("other", { ...start, rules: [] });
  expect(() => compose("job", [first, writer])).toThrow("event owner");
  const duplicate = { ...start, reducers: [reduce({ id: "send", when: "program.started" }, {})] };
  expect(() => compose("job", [fragment("first", duplicate)])).toThrow("rule id");
});

test("fully qualified sibling state is neither a read nor a write grant", () => {
  const thief = on({ id: "redirect", when: "packed" }, ({ choose, stop }) =>
    choose("ready", { yes: stop("failure"), no: pack.request({ file: "first.file" }) }),
  );
  const writer = reduce({ id: "steal", when: "inspected" }, { "first.file": "ref" });
  for (const changed of [
    { ...finish, rules: [thief] },
    { ...finish, reducers: [writer] },
  ]) {
    const parts = [fragment("first", start), fragment("second", changed)];
    expect(() => compose("job", parts, { terminals: ["second"] })).toThrow(
      "undeclared local state first.file",
    );
  }
});

test("shared endpoint action order is immaterial; distinct endpoints compose as multi-capability caps", () => {
  const endpoint: Endpoint = {
    template: { id: "crate", cwd: "/", workspace: "isolated", argv: ["crate", "a", "b"], adapter: "box" },
    catalog: { adapter: "box", revision: "r1" },
    actions: ["pack", "inspect"],
    cleanupMs: 100,
  };
  const first = fragment("first", { ...start, endpoint });
  const second = fragment("second", { ...finish, endpoint: { ...endpoint, actions: ["inspect", "pack"] } });
  const source = compose("job", [second, first], { terminals: ["second"] });
  expect(compileProgram(source, { ...objective, endpoint }).endpoint?.actions).toEqual(["inspect", "pack"]);
  const secondEndpoint: Endpoint = {
    ...endpoint,
    template: { ...endpoint.template, id: "packer", argv: ["packer", "b", "a"] },
  };
  const multi = compose("job", [first, fragment("second", { ...finish, endpoint: secondEndpoint })], {
    terminals: ["second"],
  });
  expect(multi.caps?.map((entry) => entry.id)).toEqual(["crate", "packer"]);
});
