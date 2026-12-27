import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type { Unit } from "./authoring.ts";
import { fragment } from "./fragments.ts";
import { cluster, program, type Source } from "./program.types.ts";

const idleName = "Idle";
const readyName = "Ready";
const keyName = "Key";
const replyName = "Reply";
const savedName = "Saved";
const skippedName = "Skipped";
const indexedName = "Indexed";

const declarations = {
  specs: [
    {
      name: "policy",
      observes: [readyName],
      initial: idleName,
      state: {},
      states: { [idleName]: { kind: "cold" } },
    },
  ],
  scopes: [{ kind: "keyed", id: "build", keyField: "key", events: [readyName], policy: "replace-by-key" }],
  schemas: { [keyName]: "string" },
  emits: { [readyName]: { key: "string" } },
  awakeables: { [replyName]: { ok: "boolean" } },
  effects: { save: { input: {}, outcomes: { [savedName]: {} } } },
  requiredReceipts: [{ action: "save", outcome: savedName }],
  members: [
    { id: "left", subject: "a" },
    { id: "right", subject: "b" },
  ],
  requires: [{ id: "audit", producer: "audit", after: [], generation: 1 }],
  mode: "attended",
  resources: [{ id: "checkout", capacity: 1, held: true }],
} as const;

function part(name: string, overrides: Partial<Source> = {}): Source {
  return { name, initial: {}, rules: [], reducers: [], ...declarations, ...overrides };
}
function nested(): Unit {
  return cluster("unit", {
    seats: {},
    rules: [],
    budget: { maxActions: 4, maxWallMs: 1000 },
    ...declarations,
  });
}

test("fragment composition and nested units keep independent metadata and deduplicate identical contracts", () => {
  const parts = [fragment("one", part("reader")), fragment("two", part("writer"))];
  const job = compile("fragment", "job", parts);
  expect(job).toMatchObject(declarations);
  expect(compile("fragment", "job", parts.toReversed())).toEqual(job);
  const host = program({ name: "host", clusters: [nested()], rules: [], ...declarations });
  expect(host).toMatchObject(declarations);
  expect(compile("fragment", "outer", [fragment("inner", host)])).toMatchObject({
    ...declarations,
    clusters: host.clusters,
  });
});

test("declarations with a shared identity cannot silently overwrite the first owner", () => {
  const unit = nested();
  const conflicts = [
    { members: declarations.members.toReversed() },
    { effects: { save: { input: {}, outcomes: { [skippedName]: {} } } } },
    { emits: { [readyName]: { key: "number" } } },
    { schemas: { [keyName]: "number" } },
    { scopes: [{ ...declarations.scopes[0], keyField: "revision" }] },
    { specs: [{ ...declarations.specs[0], state: { active: true } }] },
    { resources: [{ id: "checkout", capacity: 2 }] },
    { mode: "service" },
  ] as const;
  for (const value of conflicts) {
    expect(() => program({ name: "outer", clusters: [unit], rules: [], ...value })).toThrow("Conflicting");
    const right = part("writer", value);
    expect(() =>
      compile("fragment", "outer", [fragment("one", part("reader")), fragment("two", right)]),
    ).toThrow("Conflicting");
  }
});

test("nested completion obligations are additive and policy references follow the fragment instance", () => {
  const next = { action: "index", outcome: indexedName };
  const policy = {
    rule: "route",
    visible: ["ready"],
    mode: "rule",
    role: "operator",
    checkpoint: "fixed",
    limit: 2,
  } as const;
  const scoped = compile("fragment", "outer", [
    fragment("a", part("source", { policy, initial: { ready: false } })),
    fragment(
      "b",
      part("extra", {
        requiredReceipts: [next],
        effects: { index: { input: {}, outcomes: { [indexedName]: {} } } },
      }),
    ),
  ]);
  expect(scoped.requiredReceipts).toEqual([...declarations.requiredReceipts, next]);
  expect(scoped.policy).toEqual({ ...policy, rule: "a.route", visible: ["a.ready"] });
});

test("legacy expression plans keep strict Boolean semantics when read by the new compiler", () => {
  const state = { current: { id: "existing" } };
  const scope = { state, event: {} };
  const current = { op: "state" as const, path: ["current"] };
  expect(compile("expression", { op: "not", arg: current }, scope).value).toBe(true);
  expect(compile("expression", { op: "and", args: [current, { op: "lit", value: true }] }, scope).value).toBe(
    false,
  );
  expect(compile("expression", { op: "not", truthy: true, arg: current }, scope).value).toBe(false);
  expect(
    compile(
      "expression",
      { op: "or", operands: true, args: [current, { op: "lit", value: "fallback" }] },
      scope,
    ).value,
  ).toEqual(state.current);
});
