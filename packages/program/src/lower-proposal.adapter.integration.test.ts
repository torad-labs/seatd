import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { evalExpr } from "./expr-eval.policy.ts";
import type { ExtensionPort, ProgramPlan, Source } from "./program.types.ts";
import { batchFrom } from "./proposal.ts";
import { deriveObjective, verifyBatch } from "./reactions.policy.ts";

const CHILD_PROGRAM_TS = `import { cap, on, program, stop } from "@seatd/program";
const runner = cap.program("runner", {
  cmd: ["/bin/echo"],
  cwd: "/tmp",
  io: "stdio",
  actions: {
    check: {
      input: { subject: "string" },
      outcomes: { checked: { stdout: "string" }, checkFailed: {} },
    },
    finalize: {
      input: { subject: "string" },
      outcomes: { finalized: { stdout: "string" }, finalizeFailed: {} },
    },
  },
});
export default program({
  name: "two-step-child",
  caps: [runner],
  limit: 2,
  timeoutMs: 10_000,
  rules: [
    on({ when: "program.started", requests: [runner.actions.check] }, (ev) =>
      runner.actions.check({ subject: ev.subject }),
    ),
    on({ when: "checked", requests: [runner.actions.finalize] }, () =>
      runner.actions.finalize({ subject: "done" }),
    ),
    on({ when: "checkFailed", stops: ["failure"] }, () => stop("failure")),
    on({ when: "finalized", stops: ["success"] }, () => stop("success")),
    on({ when: "finalizeFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const PARENT_BATCH_FROM_TS = `import { attach, batchFrom, cap, instantiate, on, port, program, stop, tsProposal } from "@seatd/program";
import childTemplate from "./child.ts";

const discoverer = cap.program("discoverer", {
  cmd: ["/bin/echo"],
  cwd: "/tmp",
  io: "jsonl",
  actions: {
    discover: {
      input: {},
      outcomes: {
        discovered: {
          targets: { kind: "array", element: "string", maxLength: 16 },
        },
      },
    },
  },
});
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
const Discovered = port<{ targets: readonly string[] }>("discovered", {
  targets: { kind: "array", element: "string", maxLength: 16 },
});

export default program({
  name: "batch-from-parent",
  caps: [discoverer, loops],
  effects: {
    fanoutAttach: {
      input: { proposal: "string", batch: "string" },
      outcomes: { fanoutDone: { status: "string" }, fanoutFailed: { reason: "string" } },
    },
  },
  limit: 6,
  timeoutMs: 60_000,
  initial: { concurrency: 3, era: 4 },
  rules: [
    on({ when: "program.started", requests: [discoverer.actions.discover] }, () =>
      discoverer.actions.discover({}),
    ),
    on({ when: Discovered, requests: [loops.actions.run] }, (ev, ctx) =>
      loops.actions.run({
        subRunId: "sub-batch-1",
        subject: "wave",
        proposal: instantiate(childTemplate),
        batch: batchFrom(ev.targets, {
          capacity: ctx.state.concurrency,
          idPrefix: \`era\${ctx.state.era}\`,
          completion: {
            maxReplacements: 1,
            minimumSuccesses: 2,
            stopAfterSuccesses: 2,
            shouldPreemptOnStop: true,
          },
        }),
      }),
    ),
    on({ when: "subprogramCompleted", attaches: ["fanoutAttach"] }, () =>
      attach("fanoutAttach", {
        proposal: tsProposal("./child.ts"),
        batch: batchFrom(
          [
            { id: "custom-a", subject: "alpha" },
            { id: "custom-b", subject: "beta" },
          ],
          { capacity: 2 },
        ),
      }),
    ),
    on({ when: "subprogramFailed", stops: ["failure"] }, () => stop("failure")),
    on({ when: "fanoutDone", stops: ["success"] }, () => stop("success")),
    on({ when: "fanoutFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

async function compileBatchFixturePair(): Promise<{
  readonly childPlan: ProgramPlan;
  readonly parentPlan: ProgramPlan;
}> {
  return await withTree(
    { "child.ts": CHILD_PROGRAM_TS, "parent.ts": PARENT_BATCH_FROM_TS },
    async (tree: string): Promise<{ readonly childPlan: ProgramPlan; readonly parentPlan: ProgramPlan }> => {
      const compiledChild = await buildProgram(`${tree}/child.ts`);
      const grant: ExtensionPort = {
        id: "fanoutAttach",
        isOpenTopology: true,
        actions: ["runner.check", "runner.finalize"],
        reserveMs: 1000,
        child: compiledChild.objective,
      };
      const rawParent: Source = JSON.parse(JSON.stringify(await buildSource(`${tree}/parent.ts`)));
      const baseObjective = deriveObjective(rawParent);
      const compiledParent = await buildProgram(`${tree}/parent.ts`, {
        ...baseObjective,
        extension: {
          maxProposals: 4,
          maxChildren: 8,
          maxActions: 32,
          maxDepth: 1,
          ports: [grant, { ...grant, id: "loops" }],
        },
      });
      return { childPlan: compiledChild, parentPlan: compiledParent };
    },
  );
}

test("batchFrom lowers in cap.subprogram and attach and synthesizes verified Batch manifests from child action budgets", async () => {
  const { childPlan, parentPlan } = await compileBatchFixturePair();

  const discoveredRule = parentPlan.bank.discovered;
  if (
    discoveredRule === undefined ||
    typeof discoveredRule.intent === "string" ||
    discoveredRule.intent.kind !== "request" ||
    discoveredRule.intent.payload?.batch === undefined
  ) {
    throw new Error("Expected lowered subprogram request with batch payload");
  }
  const renderedDynamic = evalExpr(discoveredRule.intent.payload.batch, {
    state: { concurrency: 3, era: 4 },
    event: { targets: ["repo-one", "repo-two", "repo-three"] },
  });
  if (typeof renderedDynamic !== "string") {
    throw new Error("Expected JSON string from lowered batchFrom expression");
  }
  expect(verifyBatch(childPlan, JSON.parse(renderedDynamic))).toEqual({
    version: 1,
    capacity: 3,
    maxActions: 8,
    slots: [
      { id: "era4-0", subject: "repo-one" },
      { id: "era4-1", subject: "repo-two" },
      { id: "era4-2", subject: "repo-three" },
    ],
    completion: {
      maxReplacements: 1,
      minimumSuccesses: 2,
      stopAfterSuccesses: 2,
      shouldPreemptOnStop: true,
    },
  });

  const attachRule = parentPlan.bank.subprogramCompleted;
  if (
    attachRule === undefined ||
    typeof attachRule.intent === "string" ||
    attachRule.intent.kind !== "attach" ||
    attachRule.intent.payload?.batch === undefined
  ) {
    throw new Error("Expected lowered attach intent with batch payload");
  }
  const renderedAttach = evalExpr(attachRule.intent.payload.batch, { state: {}, event: {} });
  if (typeof renderedAttach !== "string") {
    throw new Error("Expected JSON string from attach batchFrom expression");
  }
  expect(verifyBatch(childPlan, JSON.parse(renderedAttach))).toEqual({
    version: 1,
    capacity: 2,
    maxActions: 4,
    slots: [
      { id: "custom-a", subject: "alpha" },
      { id: "custom-b", subject: "beta" },
    ],
  });
});

test("batchFrom rejects non-positive capacity, duplicate slot IDs, and insufficient explicit maxActions", async () => {
  const { childPlan } = await compileBatchFixturePair();
  expect(() => batchFrom(["x"], { capacity: 0 })).toThrow("capacity");
  expect(() =>
    verifyBatch(
      childPlan,
      JSON.parse(
        batchFrom(
          [
            { id: "dup", subject: "a" },
            { id: "dup", subject: "b" },
          ],
          { capacity: 1 },
        ),
      ),
    ),
  ).toThrow("Duplicate batch slot: dup");
  const underProvisionedBudget = 3;
  expect(() =>
    verifyBatch(
      childPlan,
      JSON.parse(batchFrom(["a", "b"], { capacity: 2, maxActions: underProvisionedBudget })),
    ),
  ).toThrow("Batch needs 4 actions");
});
