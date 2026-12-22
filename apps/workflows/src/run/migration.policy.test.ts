import { expect, test } from "bun:test";
import type { WorkflowNode, WorkflowPlan } from "@seatd/workflow/plan";
import { END, planOf, running, WAIT, worker } from "./_fixtures.ts";
import { fail, fence, resolveCase, settle } from "./advance.machine.ts";
import { stopRun } from "./graph.machine.ts";
import type { Graph } from "./graph.types.ts";
import { migrate } from "./migration.policy.ts";

const ACCEPT = { outcome: "accepted", output: { value: "receipt" } };

test("migration cannot add a read of a projection that was never frozen", () => {
  const gate = { ...WAIT, kind: "human", role: "lead", protects: [] } as const;
  const last = { ...gate, edges: [{ outcome: "accepted", target: "done" }] };
  const plan = planOf({
    work: worker("hold"),
    hold: { ...gate, edges: [{ outcome: "accepted", target: "later" }] },
    later: last,
  });
  const run = running("frozen", plan);
  const first = run.effects.at(0);
  if (first === undefined) {
    throw new Error("missing work");
  }
  settle(run, fence(run, first.id), { at: 1, result: ACCEPT, evidence: "receipt" });
  first.cleanup = "settled";
  const later = { ...last, reads: [{ node: "work", field: "$pipeFacts" }] };
  const edited = { ...plan, nodes: { ...plan.nodes, later } };
  expect(() => migrate(run, edited, { at: 2, digest: run.digest })).toThrow("projection");
  expect(run.migrations).toBeEmpty();
});

test("plan migration requires a frozen boundary, compatible old evidence and the expected digest", () => {
  const run = running("migrate");
  const { plan } = run;
  expect(() => migrate(run, plan, { at: 1, digest: run.digest })).toThrow("quiescent");
  stopRun(run, { status: "cancelled" });
  expect(() => migrate(run, plan, { at: 1, digest: run.digest })).toThrow("quiescent");
  const paused = running(
    "wait",
    planOf({
      work: {
        ...WAIT,
        kind: "human",
        role: "lead",
        protects: [],
        edges: [{ outcome: "accepted", target: "done" }],
      },
    }),
  );
  const { digest: before } = paused;
  expect(() => migrate(paused, plan, { at: 1, digest: before })).toThrow("frozen");
  const filtered = { ...paused.plan, translator: { facts: ["usage"] } };
  expect(() => migrate(paused, filtered, { at: 1, digest: before })).toThrow("translator");
  migrate(paused, { ...paused.plan, name: "edited" }, { at: 1, digest: before });
  expect(paused.migrations[0]?.from).toBe(before);
  expect(() => migrate(paused, plan, { at: 1, digest: before })).toThrow("quiescent");
});

const GATE = {
  ...WAIT,
  kind: "human",
  role: "lead",
  result: { approved: "boolean" },
  protects: [{ node: "work", field: "value" }],
} as const;
const HOLD = {
  ...WAIT,
  kind: "human",
  role: "lead",
  protects: [],
  edges: [{ outcome: "accepted", target: "done" }],
} as const;

function verdicts(again: string): Pick<WorkflowNode, "edges"> {
  return {
    edges: [
      { outcome: "approved", target: "hold" },
      { outcome: "rejected", target: again, max: 2, exhausted: "done" },
    ],
  };
}

/** A run rejected once, then approved, now waiting at `hold`. */
function approvedOnce(plan: WorkflowPlan): Graph {
  const run = running("carried", plan);
  for (const approved of [false, true]) {
    const effect = run.effects.at(-1);
    const outcome = { true: "approved", false: "rejected" }[`${approved}`];
    if (effect === undefined) {
      throw new Error("missing work");
    }
    settle(run, fence(run, effect.id), { at: 1, result: ACCEPT, evidence: "receipt" });
    effect.cleanup = "settled";
    const id = run.cases.at(-1)?.id ?? "";
    resolveCase(run, id, { actor: { kind: "host" }, result: { outcome, output: { approved } }, at: 2 });
  }
  return run;
}

const OLD = planOf({ work: worker("gate"), gate: { ...GATE, ...verdicts("work") }, hold: HOLD });
const NEW = {
  ...OLD,
  start: "draft",
  nodes: {
    draft: { ...worker("gate"), result: { text: "string", kind: "string" } },
    gate: { ...GATE, protects: [{ node: "draft", field: "text" }], ...verdicts("draft") },
    hold: HOLD,
    done: END,
  },
} as const;
const RENAMES = {
  nodes: { work: "draft" },
  outputs: { draft: { text: { from: "value" }, kind: { value: "note" } } },
};

test("a migration that loses evidence, a decision's values or a spent budget changes nothing", () => {
  const run = approvedOnce(OLD);
  const spec = { ...RENAMES, from: run.digest };
  const budget = { node: "gate", outcome: "rejected" };
  const forged = { draft: { ...RENAMES.outputs.draft, text: { value: "forged" } } };
  const before = structuredClone(run);
  for (const [migrations, reason] of [
    [[], "unknown workflow node"],
    [[{ ...spec, outputs: {} }], "result field"],
    [[{ ...spec, outputs: forged }], "protected"],
    [[{ ...spec, counters: [budget] }], "still there"],
    [[{ ...spec, counters: [{ ...budget, to: budget, used: 0 }] }], "retry counter"],
  ] as const) {
    expect(() => migrate(run, { ...NEW, migrations }, { at: 3, digest: run.digest })).toThrow(reason);
    expect(run).toEqual(before);
  }
});

test("a rename cannot give one step's value to another that keeps its name", () => {
  const step = (target: string): WorkflowNode => worker(target);
  const run = running("merged", planOf({ work: step("second"), second: step("hold"), hold: HOLD }));
  for (const value of ["first", "second"]) {
    const effect = run.effects.at(-1);
    if (effect === undefined) {
      throw new Error("missing work");
    }
    const result = { outcome: "accepted", output: { value } };
    settle(run, fence(run, effect.id), { at: 1, result, evidence: value });
    effect.cleanup = "settled";
  }
  const before = structuredClone(run);
  const plan = {
    ...planOf({ second: step("hold"), hold: HOLD }),
    start: "second",
    migrations: [{ from: run.digest, nodes: { work: "second" } }],
  };
  expect(() => migrate(run, plan, { at: 2, digest: run.digest })).toThrow("one step of two");
  expect(run).toEqual(before);
});

test("a declared migration renames steps, reshapes outputs and carries spent budgets", () => {
  const run = approvedOnce(OLD);
  const { counters, digest: from } = structuredClone(run);
  migrate(run, { ...NEW, migrations: [{ ...RENAMES, from }] }, { at: 3, digest: from });
  expect(run.accepted[0]).toMatchObject({ node: "draft", output: { text: "receipt", kind: "note" } });
  expect(run.counters).toEqual(counters);
  expect(run.migrations[0]?.changes).toHaveLength(2);
  resolveCase(run, run.cases.at(-1)?.id ?? "", {
    actor: { kind: "host" },
    result: { outcome: "accepted", output: {} },
    at: 4,
  });
  expect(run.status).toBe("end");
});

type Asked = "decide" | "agent" | "pool";
const VERDICTS = ["accepted", "declined"] as const;

/** A step that reads what `work` gave, and whose verdict somebody or some session has given. */
function verdict(kind: Asked, outcomes: readonly string[] = VERDICTS): WorkflowNode {
  const reads = [{ node: "work", field: "value" }];
  const edges = outcomes.map((outcome) => ({ outcome, target: "hold" }));
  if (kind === "agent") {
    return { ...worker("hold", "peer"), reads, edges };
  }
  const pool = { pool: ["peer"], decide: [] }[kind];
  return { ...WAIT, kind: "decide", pool, outcomes, reads, edges };
}

function judged(kind: Asked, plan: WorkflowPlan): Graph {
  const run = running("judged", plan);
  const first = run.effects.at(0);
  settle(run, fence(run, first?.id ?? ""), { at: 1, result: ACCEPT, evidence: "receipt" });
  if (kind === "pool") {
    const result = { outcome: "accepted", output: {} };
    settle(run, fence(run, run.effects.at(-1)?.id ?? ""), { at: 2, result, evidence: "receipt" });
  } else {
    for (let effect = run.effects.at(-1); effect !== first && effect?.state === "intended"; ) {
      fail(run, fence(run, effect.id), { at: 2, reason: "lost", isUncertain: false });
      effect = run.effects.at(-1);
    }
    const output = { decide: {}, agent: { value: "by hand" } }[kind];
    const id = run.cases.at(-1)?.id ?? "";
    resolveCase(run, id, { actor: { kind: "host" }, result: { outcome: "accepted", output }, at: 3 });
  }
  for (const effect of run.effects) {
    effect.cleanup = "settled";
  }
  return run;
}

test.each(["decide", "agent", "pool"] as const)(
  "a verdict of kind %p keeps its values and its question",
  (kind) => {
    const plan = planOf({ work: worker("next"), next: verdict(kind), hold: HOLD });
    const run = judged(kind, plan);
    const options = { at: 4, digest: run.digest };
    const forged = { from: run.digest, outputs: { work: { value: { value: "forged" } } } };
    expect(() => migrate(run, { ...plan, migrations: [forged] }, options)).toThrow("values");
    const next = verdict(kind, ["accepted", "postponed"]);
    expect(() => migrate(run, { ...plan, nodes: { ...plan.nodes, next } }, options)).toThrow("frozen case");
    migrate(run, { ...plan, name: "edited" }, options);
    expect(run.migrations).toHaveLength(1);
  },
);
