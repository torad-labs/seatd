import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import {
  BAD_CALL_TEMPLATE_TS,
  BAD_CYCLIC_TS,
  BAD_MUTABLE_TS,
  BAD_MUTATED_OBJ_TS,
  BINDINGS_HELPER_TS,
  CHILD_TS,
  HELPER_CHILD_TS,
  PARENT_TS,
} from "./_proposal-fixtures.ts";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { evalExpr } from "./expr-eval.policy.ts";
import type { ExtensionPort, ProgramPlan, Source } from "./program.types.ts";
import { PROPOSAL_ENVELOPE_TAG, PROPOSAL_ENVELOPE_VERSION } from "./proposal.ts";
import { deriveObjective } from "./reactions.policy.ts";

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

test("allows imported child programs that use build-time helper modules in instantiate", async () => {
  const parentPlan = await withTree(
    { "bindings.ts": BINDINGS_HELPER_TS, "child.ts": HELPER_CHILD_TS, "parent.ts": PARENT_TS },
    compileProposalParent,
  );
  const subRule = parentPlan.bank.clean;
  if (
    subRule === undefined ||
    typeof subRule.intent === "string" ||
    subRule.intent.kind !== "request" ||
    subRule.intent.payload?.proposal === undefined
  ) {
    throw new Error("Expected lowered request payload with proposal expression");
  }
  const testEra = 7;
  const rendered = evalExpr(subRule.intent.payload.proposal, {
    state: { era: testEra, nextTs: "/workspace/branch.ts", summaryJson: "" },
    event: { tsPath: "/workspace/branch.ts" },
  });
  if (typeof rendered !== "string") {
    throw new Error("Expected JSON string from lowered instantiate expression");
  }
  const parsed = JSON.parse(rendered);
  expect(parsed.initial).toEqual({ era: testEra, focus: "turn-commit" });
  expect(JSON.parse(parsed.templateJson)).toMatchObject({ name: "helper-drill-child" });
});

test("rejects mutable, mutated, cyclic, or call-expression captures passed to instantiate", async () => {
  await withTree(
    {
      "bad-mutable.ts": BAD_MUTABLE_TS,
      "bad-mutated.ts": BAD_MUTATED_OBJ_TS,
      "bad-cyclic.ts": BAD_CYCLIC_TS,
      "bad-call.ts": BAD_CALL_TEMPLATE_TS,
    },
    async (tree) => {
      await expect(buildProgram(`${tree}/bad-mutable.ts`)).rejects.toThrow();
      await expect(buildProgram(`${tree}/bad-mutated.ts`)).rejects.toThrow();
      await expect(buildProgram(`${tree}/bad-cyclic.ts`)).rejects.toThrow("cyclic constructor capture");
      await expect(buildProgram(`${tree}/bad-call.ts`)).rejects.toThrow();
    },
  );
});
