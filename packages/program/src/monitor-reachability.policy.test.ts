import { expect, test } from "bun:test";
import type { Source, SpecMonitor } from "./program-data.types.ts";
import { compileProgram } from "./reactions.policy.ts";

const source: Source = {
  name: "documents",
  initial: {},
  reducers: [],
  effects: {
    prepare: { input: {}, outcomes: { Ready: {} } },
    save: { input: {}, outcomes: { Saved: { valid: "boolean" }, Lost: {} } },
  },
  rules: [
    { id: "start", when: "program.started", intent: { kind: "request", action: "prepare", reads: {} } },
    { id: "store", when: "Ready", intent: { kind: "request", action: "save", reads: {} } },
    { id: "complete", when: "Saved", intent: { kind: "stop", disposition: "success" } },
    { id: "abort", when: "Lost", intent: { kind: "stop", disposition: "failure" } },
  ],
};
function gate(on: SpecMonitor["states"][string]["on"]): SpecMonitor {
  return {
    name: "gate",
    observes: ["program.started", "Ready", "Saved", "Lost"],
    state: {},
    initial: "idle",
    successStates: ["passed"],
    states: {
      idle: { kind: "cold", on: { Ready: "waiting" } },
      waiting: { kind: "hot", ...(on && { on }) },
      passed: { kind: "cold" },
      failed: { kind: "cold" },
    },
  };
}

test("an earlier producer cannot cool a later state, and an event already consumed cannot re-fire", () => {
  const early = gate({ "program.started": "passed" });
  expect(() => compileProgram({ ...source, specs: [early] })).toThrow(
    "HOT_TRAP: gate: idle → Ready → waiting",
  );
  const good = gate({ Saved: "passed", Lost: "failed" });
  const plan = compileProgram({
    ...source,
    specs: [
      {
        ...good,
        states: { ...good.states, passed: { kind: "cold", on: { Ready: "trap" } }, trap: { kind: "hot" } },
      },
    ],
  });
  expect(plan.specs?.[0]?.name).toBe("gate");
});

test("literal false guards and transitions shadowed by an unconditional case provide no escape", () => {
  const impossible = gate({
    Saved: [{ guard: { op: "lit", value: false }, to: "passed" }, { to: "waiting" }],
  });
  expect(() => compileProgram({ ...source, specs: [impossible] })).toThrow("HOT_TRAP");
  const shadowed = gate({ Saved: [{ to: "waiting" }, { to: "passed" }] });
  expect(() => compileProgram({ ...source, specs: [shadowed] })).toThrow("HOT_TRAP");
});

test("a possibly uncertified branch cannot borrow the other branch's proof", () => {
  const guard = {
    op: "eq",
    left: { op: "event", path: ["valid"] },
    right: { op: "lit", value: true },
  } as const;
  const monitor = gate({ Saved: [{ guard, to: "passed" }, { to: "failed" }], Lost: "failed" });
  expect(() => compileProgram({ ...source, specs: [monitor] })).toThrow("UNSEALED_CUT");
  const aligned: Source = {
    ...source,
    specs: [monitor],
    rules: source.rules.map((rule) =>
      rule.when !== "Saved"
        ? rule
        : {
            ...rule,
            intent: {
              kind: "match",
              branches: [
                { guard, intent: { kind: "stop", disposition: "success" } },
                { intent: { kind: "stop", disposition: "failure" } },
              ],
            },
          },
    ),
  };
  expect(compileProgram(aligned).objective.contract?.proof).toBe("Saved");
});
