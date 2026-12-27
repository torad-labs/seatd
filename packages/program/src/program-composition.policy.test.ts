import { expect, test } from "bun:test";
import { buildUnifiedFixture } from "./_program-composition.ts";
import { cap } from "./capabilities.types.ts";
import { cluster, computeDrainOrder } from "./cluster.ts";
import { fragment } from "./fragments.ts";
import { type Capability, type CheckObjective, on, program, spec } from "./program.types.ts";
import { compileProgram, verifyBatch, verifyReactions } from "./reactions.policy.ts";
import { matchesShape } from "./schema-match.policy.ts";

const BATCH_SLOTS = 2;
const BATCH_MAX_ACTIONS = 8;
const CAP_COUNT = 3;

test("unified version 2 composes caps, cluster, schemas, specs, scopes, chooseMenu, routes and batch orthogonally", () => {
  const { source, objective, schemas, drainOrder } = buildUnifiedFixture();
  expect(drainOrder.at(-1)).toBe("world");
  expect(drainOrder.slice(0, 2).toSorted()).toEqual(["events", "trainer"]);

  const plan = compileProgram(source, objective);
  expect(plan.version).toBe(2);
  expect(plan.caps?.length).toBe(CAP_COUNT);
  expect(plan.specs?.length).toBe(1);
  expect(plan.bank.aborted?.intent).toMatchObject({ kind: "stop", disposition: "failure" });
  expect(plan.scopes?.length).toBe(1);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), objective)).toEqual(plan);

  const batch = verifyBatch(plan, {
    version: 1,
    capacity: BATCH_SLOTS,
    maxActions: BATCH_MAX_ACTIONS,
    slots: [
      { id: "slot-1", subject: "case-a" },
      { id: "slot-2", subject: "case-b" },
    ],
  });
  expect(batch.slots.length).toBe(BATCH_SLOTS);

  const verifiedShape = objective.contract?.effects.step?.outcomes.verified ?? {};
  expect(
    matchesShape(
      verifiedShape,
      { verdict: "clean", arms: [{ student: 94, reference: 81 }], note: null },
      schemas,
    ),
  ).toBe(true);
  expect(
    matchesShape(
      verifiedShape,
      { verdict: "invalid", arms: [{ student: 94, reference: 81 }], note: null },
      schemas,
    ),
  ).toBe(false);
});

test("reject cyclic emit microsteps at compile time with shortest cycle trace", () => {
  const source = program({
    name: "emit-loop",
    initial: {},
    reducers: [],
    rules: [
      on({ id: "start", when: "program.started" }, ({ emit }) => emit("ping")),
      on({ id: "onPing", when: "ping" }, ({ emit }) => emit("pong")),
      on({ id: "onPong", when: "pong" }, ({ emit }) => emit("ping")),
      on({ id: "done", when: "finished" }, ({ stop }) => stop("success")),
    ],
  });
  const objective: CheckObjective = {
    action: "work",
    timeoutMs: 1000,
    contract: spec({
      scope: "loop",
      limit: 2,
      proof: "finished",
      emits: { ping: {}, pong: {} },
      effects: { work: { input: {}, outcomes: { finished: {} } } },
    }),
  };
  expect(() => compileProgram(source, objective)).toThrow("EMIT_CYCLE: ping → pong → ping");
});

test("reject HOT_TRAP monitor with shortest counterexample path", () => {
  const trappedMonitor = spec("preview", {
    observes: ["program.started", "missing.verdict"],
    state: {},
    initial: "idle",
    states: {
      idle: { kind: "cold", on: { "program.started": "checking" } },
      checking: { kind: "hot", on: { "missing.verdict": "passed" } },
      passed: { kind: "cold" },
    },
  });
  const source = program({
    name: "hot-trap",
    specs: [trappedMonitor],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("check", {})),
      on({ id: "done", when: "checked" }, ({ stop }) => stop("success")),
    ],
  });
  const objective: CheckObjective = {
    action: "check",
    timeoutMs: 1000,
    contract: spec({
      scope: "trap",
      limit: 1,
      proof: "checked",
      effects: { check: { input: {}, outcomes: { checked: {} } } },
    }),
  };
  expect(() => compileProgram(source, objective)).toThrow(
    "HOT_TRAP: preview: idle → program.started → checking → no produced path to cold",
  );
});

test("reject UNSEALED_CUT when stop(success) is reachable while a monitor can remain hot", () => {
  const unsealedMonitor = spec("audit", {
    observes: ["program.started", "audited"],
    state: {},
    initial: "idle",
    successStates: ["sealed"],
    isSealed: true,
    states: {
      idle: { kind: "cold", on: { "program.started": "pending" } },
      pending: { kind: "hot", on: { audited: "sealed" } },
      sealed: { kind: "cold" },
    },
  });
  const source = program({
    name: "unsealed",
    specs: [unsealedMonitor],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("run", {})),
      on({ id: "premature", when: "done" }, ({ stop }) => stop("success")),
      on({ id: "afterAudit", when: "audited" }, ({ stop }) => stop("failure")),
    ],
  });
  const objective: CheckObjective = {
    action: "run",
    timeoutMs: 1000,
    contract: spec({
      scope: "seal",
      limit: 2,
      proof: "done",
      effects: { run: { input: {}, outcomes: { done: {}, audited: {} } } },
    }),
  };
  expect(() => compileProgram(source, objective)).toThrow(
    "UNSEALED_CUT: program.started → done → stop(success) while monitor audit is hot (pending)",
  );
});

test("cluster rejects cyclic capability dependencies and fragment multi-cap composition preserves both", () => {
  const cyclicA: Capability = cap.service("a", {
    mode: "shared-service",
    revision: "1",
    capacity: 1,
    queue: 1,
    actions: ["opA"],
    dependsOn: ["b"],
  });
  const cyclicB: Capability = cap.service("b", {
    mode: "shared-service",
    revision: "1",
    capacity: 1,
    queue: 1,
    actions: ["opB"],
    dependsOn: ["a"],
  });
  expect(() => computeDrainOrder([cyclicA, cyclicB])).toThrow("Cyclic capability dependency");

  const built = cluster("two-stage", {
    caps: [
      cap.service("db", { mode: "shared-service", revision: "1", capacity: 1, queue: 1, actions: ["query"] }),
      cap.service("api", {
        mode: "shared-service",
        revision: "1",
        capacity: 1,
        queue: 1,
        actions: ["serve"],
        dependsOn: ["db"],
      }),
    ],
    budget: { maxActions: 4, timeoutMs: 1000 },
    fragments: [
      fragment("f1", {
        name: "f1",
        initial: { x: 0 },
        reducers: [],
        rules: [on({ id: "r1", when: "program.started" }, ({ request }) => request("query", {}))],
      }),
    ],
  });
  expect(built.spec.drainOrder).toEqual(["api", "db"]);
  expect(built.source?.caps?.map((entry) => entry.id)).toEqual(["api", "db"]);
});
