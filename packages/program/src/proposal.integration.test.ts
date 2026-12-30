import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { evalExpr } from "./expr-eval.policy.ts";
import type { ExtensionPort, ProgramPlan, Source } from "./program.types.ts";
import { PROPOSAL_ENVELOPE_TAG, PROPOSAL_ENVELOPE_VERSION } from "./proposal.ts";
import { deriveObjective } from "./reactions.policy.ts";

const CHILD_TS = `import { cap, on, program, stop } from "@seatd/program";
const worker = cap.program("worker", {
  cmd: ["/bin/echo"],
  cwd: "/tmp",
  io: "stdio",
  actions: {
    drill: {
      input: { focus: "string" },
      outcomes: { drilled: { stdout: "string" }, drillFailed: {} },
    },
  },
});
export default program({
  name: "drill-child",
  caps: [worker],
  limit: 2,
  timeoutMs: 10_000,
  initial: { era: 1, focus: "baseline" },
  rules: [
    on({ id: "run-drill", when: "program.started", reads: ["focus"], requests: [worker.actions.drill] }, (_, ctx) =>
      worker.actions.drill({ focus: ctx.state.focus }),
    ),
    on({ id: "drill-ok", when: "drilled", stops: ["success"] }, () => stop("success")),
    on({ id: "drill-err", when: "drillFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const PARENT_TS = `import { attach, cap, instantiate, on, port, program, reduce, stop, tsProposal } from "@seatd/program";
import drillChild from "./child.ts";
const gate = cap.program("gate", {
  cmd: ["/bin/echo"],
  cwd: "/tmp",
  io: "jsonl",
  actions: {
    probe: {
      input: { era: "number" },
      outcomes: { clean: { tsPath: "string" }, transientErr: { reason: "string" } },
      retry: { maxAttempts: 3, backoffMs: 100, multiplier: 2, retryOutcomes: ["transientErr"] },
    },
  },
});
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
const cleanPort = port<{ tsPath: string }>("clean", { tsPath: "string" });
const initial = { era: 2, nextTs: "", summaryJson: "", inlineJson: "{\\"name\\":\\"str-child\\"}" };
export default program({
  name: "proposal-parent",
  caps: [gate, loops],
  effects: {
    evolveBranch: {
      input: { proposal: "string" },
      outcomes: { branchDone: { child: "string" }, branchRefused: { reason: "string" } },
    },
  },
  limit: 8,
  timeoutMs: 60_000,
  initial,
  reducers: [
    reduce<{ tsPath: string }, typeof initial>(cleanPort, (state, event) => ({
      nextTs: event.tsPath,
      summaryJson: JSON.stringify({ era: state.era, path: event.tsPath }),
    })),
  ],
  rules: [
    on<unknown, typeof initial>(
      { id: "start-gate", when: "program.started", reads: ["era"], requests: [gate.actions.probe] },
      (_, ctx) => gate.actions.probe({ era: ctx.state.era }),
    ),
    on({ id: "on-transient-exhausted", when: "transientErr", stops: ["failure"] }, () => stop("failure")),
    on<{ tsPath: string }, typeof initial>(
      { id: "run-typed-subprogram", when: cleanPort, reads: ["era"], requests: [loops.actions.run] },
      (_, ctx) =>
        loops.actions.run({
          subRunId: "sub-1",
          subject: "s1",
          proposal: instantiate(drillChild, { era: ctx.state.era, focus: "turn-commit" }),
          batch: "",
        }),
    ),
    on<unknown, typeof initial>(
      { id: "attach-ts-child", when: "subprogramCompleted", reads: ["era", "nextTs"], attaches: ["evolveBranch"] },
      (_, ctx) =>
        attach("evolveBranch", {
          proposal: tsProposal(ctx.state.nextTs, { initial: { era: ctx.state.era } }),
        }),
    ),
    on<unknown, typeof initial>(
      { id: "sub-fail", when: "subprogramFailed", reads: ["era", "inlineJson"], attaches: ["evolveBranch"] },
      (_, ctx) =>
        attach("evolveBranch", {
          proposal:
            ctx.state.era > 1
              ? instantiate({ name: "inline-obj-child", initial: { focus: "inline" } }, { era: ctx.state.era })
              : instantiate(ctx.state.inlineJson, { era: ctx.state.era }),
        }),
    ),
    on({ id: "branch-ok", when: "branchDone", stops: ["success"] }, () => stop("success")),
    on({ id: "branch-no", when: "branchRefused", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const BAD_MUTABLE_TS = `import { cap, instantiate, on, program, stop } from "@seatd/program";
let mutableChild = { name: "bad" };
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
export default program({
  name: "bad",
  caps: [loops],
  limit: 2,
  timeoutMs: 10_000,
  initial: { era: 1 },
  rules: [
    on({ id: "go", when: "program.started", reads: ["era"], requests: [loops.actions.run] }, (_, ctx) =>
      loops.actions.run({ subRunId: "s", subject: "x", proposal: instantiate(mutableChild, { era: ctx.state.era }), batch: "" }),
    ),
    on({ id: "ok", when: "subprogramCompleted", stops: ["success"] }, () => stop("success")),
    on({ id: "no", when: "subprogramFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

async function compileProposalParent(tree: string): Promise<ProgramPlan> {
  const childPlan = await buildProgram(`${tree}/child.ts`);
  const childGrant: ExtensionPort = {
    id: "evolveBranch",
    isOpenTopology: true,
    actions: ["worker.drill"],
    reserveMs: 1000,
    child: childPlan.objective,
  };
  const loopGrant: ExtensionPort = { ...childGrant, id: "loops" };
  const rawParent: Source = JSON.parse(JSON.stringify(await buildSource(`${tree}/parent.ts`)));
  const baseObj = deriveObjective(rawParent);
  return await buildProgram(`${tree}/parent.ts`, {
    ...baseObj,
    extension: {
      maxProposals: 8,
      maxChildren: 4,
      maxActions: 16,
      maxDepth: 1,
      ports: [childGrant, loopGrant],
    },
  });
}

function evaluateRuntimeInstantiateBranches(parentPlan: ProgramPlan): {
  readonly objRendered: unknown;
  readonly strRendered: unknown;
} {
  const failRule = parentPlan.bank.subprogramFailed;
  if (
    failRule === undefined ||
    typeof failRule.intent === "string" ||
    failRule.intent.kind !== "attach" ||
    failRule.intent.payload?.proposal === undefined
  ) {
    throw new Error("Expected lowered attach rule for runtime-bound instantiate");
  }
  const proposalExpr = failRule.intent.payload.proposal;
  return {
    objRendered: evalExpr(proposalExpr, {
      state: { era: 2, nextTs: "", summaryJson: "", inlineJson: '{"name":"str-child"}' },
      event: {},
    }),
    strRendered: evalExpr(proposalExpr, {
      state: { era: 1, nextTs: "", summaryJson: "", inlineJson: '{"name":"str-child"}' },
      event: {},
    }),
  };
}

test("lowers instantiate, tsProposal, JSON.stringify, and action retry cleanly", async () => {
  const parentPlan = await withTree({ "child.ts": CHILD_TS, "parent.ts": PARENT_TS }, compileProposalParent);
  expect(parentPlan.objective.contract?.effects["gate.probe"]?.retry).toEqual({
    maxAttempts: 3,
    backoffMs: 100,
    multiplier: 2,
    retryOutcomes: ["transientErr"],
  });
  const subRule = parentPlan.bank.clean;
  if (
    subRule === undefined ||
    typeof subRule.intent === "string" ||
    subRule.intent.kind !== "request" ||
    subRule.intent.payload?.proposal === undefined
  ) {
    throw new Error("Expected lowered request payload with proposal expression");
  }
  const testEra = 5;
  const rendered = evalExpr(subRule.intent.payload.proposal, {
    state: { era: testEra, nextTs: "/workspace/branch.ts", summaryJson: "" },
    event: { tsPath: "/workspace/branch.ts" },
  });
  if (typeof rendered !== "string") {
    throw new Error("Expected JSON string from lowered instantiate expression");
  }
  const parsed = JSON.parse(rendered);
  expect(parsed[PROPOSAL_ENVELOPE_TAG]).toBe(PROPOSAL_ENVELOPE_VERSION);
  expect(parsed.initial).toEqual({ era: testEra, focus: "turn-commit" });
  expect(parsed.templateJson).not.toContain("__source_");
  expect(JSON.parse(parsed.templateJson)).toMatchObject({ name: "drill-child" });

  const { objRendered, strRendered } = evaluateRuntimeInstantiateBranches(parentPlan);
  if (typeof objRendered !== "string" || typeof strRendered !== "string") {
    throw new Error("Expected JSON strings from runtime-bound instantiate expressions");
  }
  expect(JSON.parse(JSON.parse(objRendered).templateJson)).toEqual({
    name: "inline-obj-child",
    initial: { focus: "inline" },
  });
  expect(JSON.parse(JSON.parse(strRendered).templateJson)).toEqual({ name: "str-child" });
});

test("rejects mutable top-level captures passed to instantiate", async () => {
  await withTree({ "bad-mutable.ts": BAD_MUTABLE_TS }, async (tree) => {
    await expect(buildProgram(`${tree}/bad-mutable.ts`)).rejects.toThrow();
  });
});
