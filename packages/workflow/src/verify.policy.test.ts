import { expect, test } from "bun:test";
import type { WorkflowPlan } from "./plan.types.ts";
import { validOutput, verifyPlan } from "./verify.policy.ts";
import {
  abort,
  agent,
  all,
  any,
  arm,
  back,
  branch,
  skip as bypass,
  decide,
  end,
  flow,
  human,
  loop,
  not,
  parallel,
  session,
  workflow,
} from "./workflow.ts";

const TEMPLATE = {
  adapter: "acp",
  argv: ["agent"],
  cwd: ".",
  workspace: "isolated",
  interfaces: ["conversation@1"],
  actions: ["input"],
} as const;
const SEAT = session("one", TEMPLATE);
const SECOND = session("two", TEMPLATE);
const OPTIONS = { session: SEAT, deadline: "1h", result: { ok: "boolean" } } as const;
const DRAFT = agent("draft", OPTIONS);
const REVIEW = agent("review", { ...OPTIONS, session: SECOND });
const GATE = human("approval", { role: "reviewer", protects: [DRAFT.output], deadline: "1d" });
const LOCK = agent("lock", { ...OPTIONS, requires: [GATE.receipt] });
const WORK = agent("work", { ...OPTIONS, reads: [DRAFT.output.ok] });
const NEEDS_REVIEW = agent("finish", { ...OPTIONS, reads: [REVIEW.output] });
const SIMPLE = workflow("workflow", flow(DRAFT, end()));
const BASIC = workflow("workflow", flow(DRAFT, WORK, end()));
const GUARDED = workflow("gate", flow(DRAFT, GATE, branch(GATE.passed, { yes: LOCK, no: abort() }), end()));

function diagnosis(plan: unknown): { code: string; trace: readonly string[] } {
  const result = verifyPlan(plan);
  if (result.ok) {
    throw new Error("Unsafe workflow accepted");
  }
  const [first] = result.diagnostics;
  if (first === undefined || first.trace.length === 0) {
    throw new Error("Expected a counterexample");
  }
  return first;
}

function checked(value: unknown): WorkflowPlan {
  const result = verifyPlan(value);
  if (!result.ok) {
    throw new Error(JSON.stringify(result.diagnostics));
  }
  return result.plan;
}

test("a plain review can require a retry instead of a substitute verdict", () => {
  const review = agent("review", { ...OPTIONS, recovery: "retry-only", attempts: 2 });
  const plan = checked(workflow("review", flow(review, end())));
  expect(plan.nodes.review).toMatchObject({ recovery: "retry-only", attempts: 2 });
  expect(diagnosis(patch(plan, "review", { recovery: "anything" })).code).toBe("recovery");
});

function patch(plan: unknown, id: string, changes: Record<string, unknown>): unknown {
  const source = checked(plan);
  return { ...source, nodes: { ...source.nodes, [id]: { ...source.nodes[id], ...changes } } };
}

test("only observable histories split the verifier's state space", () => {
  const steps = Array.from({ length: 36 }, () =>
    decide({ deadline: "1h", answers: { retry: bypass(), proceed: bypass() } }),
  );
  expect(checked(workflow("choices", flow(...steps))).name).toBe("choices");
});

test("a named panel repeats from its fork, never from an unpopulated join", () => {
  const review = { ...OPTIONS, result: { hasBlockingFindings: "boolean" } } as const;
  const panel = parallel("panel", [agent("first", review), agent("second", { ...review, session: SECOND })], {
    deadline: "1h",
  });
  const repeat = loop([panel], { max: 3, until: not(panel.output.hasBlockingFindings), exhausted: abort() });
  expect(checked(workflow("panel", repeat)).start).toBe("fork-panel");
});

test("broken control nodes and duplicate, disconnected or unowned paths are refused", () => {
  const panel = workflow("panel", parallel("panel", [DRAFT, REVIEW], { deadline: "1h" }));
  const edges = [
    { outcome: "draft", target: "draft" },
    { outcome: "review", target: "draft" },
  ];
  expect(diagnosis(patch(panel, "fork-panel", { edges })).code).toBe("scope");
  expect(diagnosis(patch(panel, "fork-panel", { join: "" })).code).toBe("fork");
  expect(diagnosis(patch(BASIC, "draft", { edges: [{}] })).code).toBe("edge");
  expect(diagnosis(patch(BASIC, "draft", { reads: null })).code).toBe("node");
  expect(diagnosis(patch(BASIC, "draft", { kind: "branch" })).code).toBe("branch");
  expect(diagnosis({ ...BASIC, start: "work" }).code).toBe("unreachable");
  expect(() => workflow("duplicate", flow(WORK, WORK))).toThrow("Duplicate workflow node");
});

test("trusted code is not needed to inspect JSON; malformed plans fail closed", () => {
  const invalid = [
    null,
    [],
    {},
    Object.create(null),
    { ...SIMPLE, version: 2 },
    { ...SIMPLE, name: " " },
    { ...SIMPLE, cases: undefined },
  ];
  expect(invalid.map((value) => diagnosis(value).code)).toEqual(invalid.map(() => "plan"));
  const self: Record<string, unknown> = { ...SIMPLE };
  self.self = self;
  expect(diagnosis(self).code).toBe("plan");
  expect(checked(JSON.parse(JSON.stringify(SIMPLE))).name).toBe("workflow");
});

test("cycles in the body, in recovery and with budgets removed are rejected", () => {
  const bounded = workflow("again", loop([DRAFT], { max: 3, until: DRAFT.output.ok, exhausted: abort() }));
  expect(checked(bounded).start).toBe("draft");
  const bad = (change: Record<string, unknown>): unknown =>
    patch(SIMPLE, "draft", { edges: [{ outcome: "accepted", target: "draft", ...change }] });
  expect(diagnosis(bad({})).trace).toEqual(["draft", "draft"]);
  expect(diagnosis(bad({ max: 1 })).code).toBe("bound");
  expect(diagnosis(bad({ max: 0, exhausted: "draft" })).code).toBe("bound");
  expect(diagnosis(bad({ max: 1, exhausted: "draft" })).code).toBe("cycle");
  expect(diagnosis(bad({ max: 1, exhausted: "missing" })).code).toBe("target");
});

test("reads require a producer on every choice, with a typed alternative", () => {
  const route = branch(REVIEW.output.ok, { yes: DRAFT, no: bypass() });
  expect(diagnosis(workflow("missing", flow(REVIEW, route, WORK))).code).toBe("output");
  const fallback = agent("fallback", { ...OPTIONS, reads: [DRAFT.output.ok.or(false)] });
  expect(checked(workflow("optional", flow(REVIEW, route, fallback))).start).toBe("review");
  const wrong = agent("bad", { ...OPTIONS, reads: [DRAFT.output.ok.or("false")] });
  expect(diagnosis(workflow("wrong", flow(DRAFT, wrong))).code).toBe("fallback");
  expect(diagnosis(patch(BASIC, "work", { reads: [{ node: "draft", field: "missing" }] })).code).toBe(
    "field",
  );
});

test("a later read cannot rely on a previous iteration to populate its first value", () => {
  const circular = loop([WORK, DRAFT], { until: DRAFT.output.ok, max: 2, exhausted: abort() });
  expect(diagnosis(workflow("first", circular)).trace).toEqual(["work"]);
});

test("rejected, absent, fabricated and superseded approvals cannot authorize a step", () => {
  expect(checked(GUARDED).start).toBe("draft");
  const rejected = workflow("unsafe", flow(DRAFT, GATE, LOCK));
  expect(diagnosis(rejected).trace).toEqual(["draft: accepted", "approval: rejected", "lock"]);
  expect(diagnosis(workflow("fake", flow(DRAFT, agent("f", { ...OPTIONS, requires: ["draft"] })))).code).toBe(
    "gate",
  );
  const stale = workflow(
    "stale",
    flow(DRAFT, GATE, branch(GATE.passed, { yes: back(DRAFT, { max: 1, exhausted: LOCK }), no: abort() })),
  );
  expect(checked(stale).name).toBe("stale");
  const superseded = workflow(
    "superseded",
    flow(
      DRAFT,
      branch(
        { node: "approval", field: "approved", fallback: false },
        {
          no: flow(
            GATE,
            branch(GATE.passed, { yes: back(DRAFT, { max: 1, exhausted: abort() }), no: abort() }),
          ),
          yes: LOCK,
        },
      ),
    ),
  );
  expect(diagnosis(superseded).code).toBe("receipt");
  expect(diagnosis(patch(GUARDED, "approval", { protects: [DRAFT.output.or({ ok: false })] })).code).toBe(
    "gate",
  );
});

test("all publishes each final member; any cannot promise a particular winner", () => {
  expect(checked(workflow("all", flow(all(DRAFT, REVIEW), WORK))).name).toBe("all");
  expect(diagnosis(workflow("race", flow(any(DRAFT, REVIEW), WORK))).code).toBe("output");
  const privateDraft = all(arm(DRAFT, WORK), REVIEW);
  const read = agent("read", { ...OPTIONS, reads: [DRAFT.output] });
  expect(diagnosis(workflow("private", flow(privateDraft, read))).code).toBe("output");
  const cross = agent("other", { ...OPTIONS, session: SECOND, reads: [DRAFT.output] });
  expect(diagnosis(workflow("cross", all(DRAFT, cross))).code).toBe("output");
});

test("neither a skipped join member nor a failed branch can silently supply results", () => {
  const choice = branch(DRAFT.output.ok, { yes: end(), no: bypass() });
  expect(diagnosis(workflow("lost", all(arm(flow(DRAFT, choice), WORK), REVIEW))).code).toBe("member");
  const fork = parallel("panel", [DRAFT, REVIEW], { deadline: "1h", failed: bypass() });
  expect(diagnosis(workflow("missing", flow(fork, NEEDS_REVIEW))).code).toBe("output");
  const plan = workflow("join", parallel("panel", [DRAFT, REVIEW], { deadline: "1h" }));
  expect(diagnosis(patch(plan, "panel", { members: ["draft"] })).code).toBe("outcomes");
  expect(diagnosis({ ...plan, start: "panel" }).code).toBe("join");
});

test("session conflicts are checked across nested, reachable arms and escalation pools", () => {
  const fresh = agent("other", { ...OPTIONS, session: session("three", TEMPLATE) });
  const more = arm(all(DRAFT, REVIEW), fresh);
  const nested = all(more, agent("also", OPTIONS));
  expect(diagnosis(workflow("clash", nested)).code).toBe("concurrency");
  const eligible = decide({ pool: [SEAT], deadline: "1h", answers: { resume: bypass() } });
  expect(diagnosis(workflow("pool", all(DRAFT, arm(eligible, REVIEW)))).code).toBe("concurrency");
  const distinct = agent("last", { ...OPTIONS, session: session("four", TEMPLATE) });
  expect(verifyPlan(workflow("peak", all(more, distinct)))).toMatchObject({
    ok: true,
    demand: { sessions: 3, slots: 3 },
  });
  expect(
    checked(
      workflow(
        "choice",
        flow(DRAFT, branch(not(DRAFT.output.ok), { yes: WORK, no: agent("other", OPTIONS) })),
      ),
    ).start,
  ).toBe("draft");
});

test("waits, roles, retries, outcomes, sessions, action contracts and checker artifacts are mandatory", () => {
  const invalid = [
    patch(SIMPLE, "draft", { deadlineMs: 0 }),
    patch(SIMPLE, "draft", { attempts: -1 }),
    patch(GUARDED, "approval", { role: " " }),
    patch(SIMPLE, "draft", { session: "absent" }),
    patch(SIMPLE, "draft", { edges: [] }),
    patch(SIMPLE, "draft", { kind: "activity", outcomes: ["accepted"] }),
  ];
  expect(invalid.map((value) => diagnosis(value).code)).toEqual([
    "deadline",
    "attempts",
    "producer",
    "session",
    "outcomes",
    "artifact",
  ]);
  for (const incomplete of [
    { adapter: "" },
    { argv: [] },
    { cwd: "" },
    { workspace: "unknown" },
    { interfaces: [] },
    { actions: [] },
  ]) {
    expect(diagnosis({ ...SIMPLE, sessions: { one: { ...TEMPLATE, ...incomplete } } }).code).toBe("template");
  }
});

test("output validation is JSON-only, rejects missing, inherited, null and ill-typed fields", () => {
  const result = { a: "object", b: "array", c: "boolean", d: "json" } as const;
  const answer = { a: {}, b: [], c: false, d: null };
  expect(validOutput(result, answer)).toBe(true);
  for (const bad of [
    {},
    { ...answer, c: "false" },
    { ...answer, b: null },
    { ...answer, a: [] },
    { ...answer, d: Number.NaN },
    Object.create(answer),
  ]) {
    expect(validOutput(result, bad)).toBe(false);
  }
});

test("cases cannot assert an undeclared outcome, contradictory approval or the wrong role", () => {
  const verdict = { node: "approval", outcome: "approved", output: { approved: true }, role: "reviewer" };
  const recorded = { name: "approve", facts: [verdict], effects: ["draft", "lock"], terminal: "end" };
  expect(diagnosis({ ...GUARDED, cases: [{ ...recorded, initial: [verdict] }] }).code).toBe("case");
  for (const change of [{ role: "other" }, { output: { approved: false } }, { outcome: "silent" }]) {
    const cases = [{ ...recorded, facts: [{ ...verdict, ...change }] }];
    expect(diagnosis({ ...GUARDED, cases }).code).toBe("case");
  }
});
