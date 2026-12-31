import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type { Exit, Source, SpecMonitor } from "./program-data.types.ts";

const ready = "Ready";
const saved = "Saved";
const lost = "Lost";
const source: Source = {
  name: "documents",
  initial: {},
  reducers: [],
  effects: {
    prepare: { input: {}, outcomes: { [ready]: {} } },
    save: { input: {}, outcomes: { [saved]: { valid: "boolean" }, [lost]: {} } },
  },
  rules: [
    { id: "start", when: "program.started", intent: { kind: "request", action: "prepare", reads: {} } },
    { id: "store", when: ready, intent: { kind: "request", action: "save", reads: {} } },
    { id: "complete", when: saved, intent: { kind: "stop", disposition: "success" } },
    { id: "abort", when: lost, intent: { kind: "stop", disposition: "failure" } },
  ],
};
function gate(on: SpecMonitor["states"][string]["on"]): SpecMonitor {
  return {
    name: "gate",
    observes: ["program.started", ready, saved, lost],
    state: {},
    initial: "idle",
    successStates: ["passed"],
    states: {
      idle: { kind: "cold", on: { [ready]: "waiting" } },
      waiting: { kind: "hot", ...(on && { on }) },
      passed: { kind: "cold" },
      failed: { kind: "cold" },
    },
  };
}

test("an earlier producer cannot cool a later state, and an event already consumed cannot re-fire", () => {
  const early = gate({ "program.started": "passed" });
  expect(() => compile("program", { ...source, specs: [early] })).toThrow(
    "HOT_TRAP: gate: idle → Ready → waiting",
  );
  const good = gate({ [saved]: "passed", [lost]: "failed" });
  const plan = compile("program", {
    ...source,
    specs: [
      {
        ...good,
        states: { ...good.states, passed: { kind: "cold", on: { [ready]: "trap" } }, trap: { kind: "hot" } },
      },
    ],
  });
  expect(plan.specs?.[0]?.name).toBe("gate");
});

test("literal false guards and transitions shadowed by an unconditional case provide no escape", () => {
  const impossible = gate({
    [saved]: [{ guard: { op: "lit", value: false }, to: "passed" }, { to: "waiting" }],
  });
  expect(() => compile("program", { ...source, specs: [impossible] })).toThrow("HOT_TRAP");
  const shadowed = gate({ [saved]: [{ to: "waiting" }, { to: "passed" }] });
  expect(() => compile("program", { ...source, specs: [shadowed] })).toThrow("HOT_TRAP");
});

const guard = {
  op: "eq",
  left: { op: "event", path: ["valid"] },
  right: { op: "lit", value: true },
} as const;

/** The source, watched by `monitor`, whose saved rule stops in success only behind the guard. */
function branching(monitor: SpecMonitor): Source {
  return {
    ...source,
    specs: [monitor],
    rules: source.rules.map((rule) => {
      if (rule.when !== saved) {
        return rule;
      }
      return {
        ...rule,
        intent: {
          kind: "match",
          branches: [
            { guard, intent: { kind: "stop", disposition: "success" } },
            { intent: { kind: "stop", disposition: "failure" } },
          ],
        },
      };
    }),
  };
}

test("a possibly uncertified branch cannot borrow the other branch's proof", () => {
  const monitor = gate({ [saved]: [{ guard, to: "passed" }, { to: "failed" }], [lost]: "failed" });
  expect(() => compile("program", { ...source, specs: [monitor] })).toThrow("UNSEALED_CUT");
  expect(compile("program", branching(monitor)).objective.contract?.proof).toBe(saved);
});

test("explicit failure aborts discharge hot error branches while waiting dead-ends still trap", () => {
  const monitor = gate({ [saved]: "passed" });
  expect(compile("program", { ...source, specs: [monitor] }).specs).toHaveLength(1);
  const abortOnly = gate({ [saved]: "passed", [lost]: "aborting" });
  expect(
    compile("program", {
      ...source,
      specs: [{ ...abortOnly, states: { ...abortOnly.states, aborting: { kind: "hot" } } }],
    }).specs,
  ).toHaveLength(1);

  const parkedOnLost: Source = {
    ...source,
    specs: [monitor],
    limit: 3,
    awakeables: { retryWake: {} },
    rules: [
      ...source.rules.filter((rule) => rule.when !== lost),
      {
        id: "parkOnLost",
        when: lost,
        wakes: ["retryWake"],
        intent: {
          kind: "awakeable",
          port: "retryWake",
          deadlineMs: 1000,
          onExpire: { kind: "stop", disposition: "failure" },
        },
      },
      { id: "afterWake", when: "retryWake", intent: { kind: "stop", disposition: "failure" } },
    ],
  };
  expect(() => compile("program", parkedOnLost)).toThrow(
    "HOT_TRAP: gate: program.started → Ready → Lost → retryWake → unresolved hot branch",
  );
});

test("a same-event failure branch may abort hot behind a cooling guard, while hot cycles still trap", () => {
  const monitor = gate({ [saved]: [{ guard, to: "passed" }] });
  expect(compile("program", branching(monitor)).objective.contract?.proof).toBe(saved);

  const retryGuard = {
    op: "eq",
    left: { op: "state", path: ["retry"] },
    right: { op: "lit", value: true },
  } as const;
  const retryWait: Exit = {
    kind: "awakeable",
    port: "retryWake",
    deadlineMs: 500,
    onExpire: { kind: "stop", disposition: "failure" },
  };
  const unpaidCycle: Source = {
    ...source,
    specs: [gate({ [saved]: "passed" })],
    limit: 3,
    initial: { retry: false },
    awakeables: { retryWake: {} },
    rules: [
      { id: "start", when: "program.started", intent: { kind: "request", action: "prepare", reads: {} } },
      { id: "store", when: ready, wakes: ["retryWake"], intent: retryWait },
      {
        id: "loop",
        when: "retryWake",
        wakes: ["retryWake"],
        intent: {
          kind: "match",
          branches: [
            { guard: retryGuard, intent: retryWait },
            { intent: { kind: "request", action: "save", reads: {} } },
          ],
        },
      },
      { id: "complete", when: saved, intent: { kind: "stop", disposition: "success" } },
      { id: "abort", when: lost, intent: { kind: "stop", disposition: "failure" } },
    ],
  };
  expect(() => compile("program", unpaidCycle)).toThrow("unbounded hot cycle");
});

test("a hot wait may expire to failure but cannot certify a hot success", () => {
  const monitor = { ...gate({ [saved]: "passed" }), observes: ["program.started", ready, saved] };
  function waiting(onExpire: Exit, deadlineMs = 100): Source {
    return {
      ...source,
      specs: [monitor],
      limit: 2,
      awakeables: { [saved]: {} },
      effects: { prepare: { input: {}, outcomes: { [ready]: {} } } },
      rules: [
        { id: "open", when: "program.started", intent: { kind: "request", action: "prepare", reads: {} } },
        {
          id: "await",
          when: ready,
          wakes: [saved],
          intent: { kind: "awakeable", port: saved, deadlineMs, onExpire },
        },
        { id: "done", when: saved, intent: { kind: "stop", disposition: "success" } },
      ],
    };
  }
  expect(
    compile("program", waiting({ kind: "stop", disposition: "failure" })).objective.contract?.proof,
  ).toBe(saved);
  const exhausted = waiting({ kind: "stop", disposition: "exhausted" });
  expect(compile("program", exhausted).specs).toHaveLength(1);
  const retry = waiting({ kind: "request", action: "prepare", reads: {} });
  expect(compile("program", retry).objective.contract?.proof).toBe(saved);
  const routed = waiting({ kind: "emit", port: "expired" });
  const expired = {
    ...routed,
    emits: { expired: {} },
    rules: [
      ...routed.rules,
      { id: "timeout", when: "expired", intent: { kind: "stop" as const, disposition: "failure" as const } },
    ],
  };
  expect(compile("program", expired).objective.contract?.proof).toBe(saved);
  expect(() => compile("program", waiting({ kind: "stop", disposition: "failure" }, 0))).toThrow(
    "positive awakeable deadline",
  );
  expect(() => compile("program", waiting({ kind: "stop", disposition: "success" }))).toThrow(
    "missing independent proof",
  );
});
