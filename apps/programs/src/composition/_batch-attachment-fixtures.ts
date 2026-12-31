import { cap, on, program, reduce, spec } from "@seatd/program/program";
import { type CheckObjective, compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { launch } from "../run/program.service.ts";

const PARENT_TIMEOUT_MS = 60_000;
const CHILD_TIMEOUT_MS = 20_000;
const RESERVE_MS = 500;
const MAX_SLOTS_SCHEMA = 16;
const STEPS_RUN = 2;
const REVISION_REDUCED = 1;
const REVISION_DISPATCHED = 2;
const REVISION_ANSWERED = 3;
const REVISION_CLOSED = 4;

const BRANCH_DONE_SHAPE = {
  child: "string",
  checkpointPath: "string",
  stepsRun: "number",
  valLoss: "number",
  result: "string",
  status: "string",
  batchStatus: "string",
  expected: "number",
  success: "number",
  winningSlots: { kind: "array", element: "string", maxLength: MAX_SLOTS_SCHEMA },
  resultsJson: "string",
  valuesJson: "string",
} as const;

const PARENT_INITIAL = {
  proposal: "",
  batch: "",
  checkpointPath: "",
  stepsRun: 0,
  valLoss: 0,
  branchResult: "",
  branchStatus: "",
  batchStatus: "",
  expected: 0,
  success: 0,
  resultsJson: "",
  valuesJson: "",
  refusalReason: "",
} as const;

const PARENT_REDUCERS = [
  reduce({ id: "save-plan", when: "planned" }, { proposal: "proposal", batch: "batch" }),
  reduce(
    { id: "save-done", when: "branchDone" },
    {
      checkpointPath: "checkpointPath",
      stepsRun: "stepsRun",
      valLoss: "valLoss",
      branchResult: "result",
      branchStatus: "status",
      batchStatus: "batchStatus",
      expected: "expected",
      success: "success",
      resultsJson: "resultsJson",
      valuesJson: "valuesJson",
    },
  ),
  reduce({ id: "save-refused", when: "branchRefused" }, { refusalReason: "reason" }),
];

function buildDrillChildPlan(cwd: string): {
  readonly childObjective: CheckObjective;
  readonly childPlan: ProgramPlan;
} {
  const drill = cap.program("drill", {
    cmd: ["/bin/drill"],
    cwd,
    io: "jsonl",
    cleanupMs: RESERVE_MS,
    actions: {
      step: {
        input: { subject: "string" },
        outcomes: { stepped: { checkpointPath: "string", valLoss: "number" }, failed: {} },
      },
    },
  });
  const childObjective: CheckObjective = {
    caps: [drill.declaration],
    action: "drill.step",
    timeoutMs: CHILD_TIMEOUT_MS,
    contract: spec({
      scope: "drill-child",
      limit: 2,
      proof: "stepped",
      effects: {
        "drill.step": {
          cap: "drill",
          input: { subject: "string" },
          outcomes: { stepped: { checkpointPath: "string", valLoss: "number" }, failed: {} },
        },
      },
    }),
  };
  const childPlan = verifiedPlan(
    compileProgram(
      program({
        name: "drill-child",
        caps: [drill],
        initial: { checkpointPath: "", stepsRun: 0 },
        reducers: [
          reduce(
            { id: "save-step", when: "stepped" },
            { checkpointPath: "checkpointPath" },
            { compute: { stepsRun: { op: "lit", value: STEPS_RUN } } },
          ),
        ],
        rules: [
          on({ id: "run-step", when: "program.started" }, ({ request }) =>
            request("drill.step", {}, { payload: { subject: { op: "event", path: ["subject"] } } }),
          ),
          on({ id: "done-step", when: "stepped" }, ({ stop }) =>
            stop("success", {
              op: "object",
              fields: {
                valLoss: { op: "event", path: ["valLoss"] },
                result: { op: "lit", value: "promoted" },
                status: { op: "lit", value: "converged" },
              },
            }),
          ),
          on({ id: "fail-step", when: "failed" }, ({ stop }) => stop("failure")),
        ],
      }),
      childObjective,
    ),
  );
  return { childObjective, childPlan };
}

function buildDrillParentObjective(
  author: ReturnType<typeof cap.program>,
  childObjective: CheckObjective,
): CheckObjective {
  return {
    caps: [author.declaration],
    action: "author.plan",
    timeoutMs: PARENT_TIMEOUT_MS,
    contract: spec({
      scope: "drill-parent",
      limit: 3,
      proof: "branchDone",
      effects: {
        "author.plan": {
          cap: "author",
          input: {},
          outcomes: { planned: { proposal: "string", batch: "string" } },
        },
        evolveBranch: {
          input: { proposal: "string", batch: "string" },
          outcomes: {
            branchDone: BRANCH_DONE_SHAPE,
            branchRefused: { reason: "string", status: "string" },
          },
        },
      },
    }),
    extension: {
      maxChildren: 4,
      maxDepth: 1,
      maxActions: 8,
      maxProposals: 4,
      ports: [{ id: "evolveBranch", child: childObjective, actions: ["drill.step"], reserveMs: RESERVE_MS }],
    },
  };
}

function buildChildAndParentPlans(cwd: string): {
  readonly childPlan: ProgramPlan;
  readonly parentPlan: ProgramPlan;
} {
  const { childObjective, childPlan } = buildDrillChildPlan(cwd);
  const author = cap.program("author", {
    cmd: ["/bin/author"],
    cwd,
    io: "jsonl",
    cleanupMs: RESERVE_MS,
    actions: { plan: { input: {}, outcomes: { planned: { proposal: "string", batch: "string" } } } },
  });
  const parentPlan = verifiedPlan(
    compileProgram(
      program({
        name: "drill-parent",
        caps: [author],
        initial: PARENT_INITIAL,
        reducers: PARENT_REDUCERS,
        rules: [
          on({ id: "ask-author", when: "program.started" }, ({ request }) => request("author.plan", {})),
          on(
            {
              id: "attach-branch",
              when: "planned",
              reads: ["proposal", "batch"],
              attaches: ["evolveBranch"],
            },
            ({ attach }) => attach("evolveBranch", { proposal: "proposal", batch: "batch" }),
          ),
          on({ id: "accept-branch", when: "branchDone" }, ({ stop }) => stop("success")),
          on({ id: "reject-branch", when: "branchRefused" }, ({ stop }) => stop("failure")),
        ],
      }),
      buildDrillParentObjective(author, childObjective),
    ),
  );
  return { childPlan, parentPlan };
}

function admitAndDispatchInitial(
  store: WorkflowStore,
  plan: ProgramPlan,
  options: { readonly run: string; readonly key: string; readonly capId: string; readonly at: number },
): {
  readonly binding: ReturnType<typeof launch>["binding"];
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
} {
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const admission = launch({ plan, run: options.run, input: "trial-input" }, options.key);
  const live = {
    binding: admission.binding,
    source: `cluster:${options.run}`,
    child: 1,
    attempt: 1,
    episode: "seat_1",
    seat: `${options.capId}-seat`,
  };
  rows.save({
    run: options.run,
    plan,
    key: options.key,
    started: options.at,
    subject: "trial-input",
    live,
    capLives: { [options.capId]: { ...live, kind: "pipe-tool" } },
  });
  journal.admit(admission, options.at);
  journal.commit(options.run, 0, { at: options.at, input: { kind: "reduce" } });
  journal.commit(options.run, REVISION_REDUCED, {
    at: options.at,
    input: { kind: "dispatch", binding: admission.binding },
  });
  return { binding: admission.binding, rows, journal };
}

function advanceParentToSentAttachment(
  store: WorkflowStore,
  parentPlan: ProgramPlan,
  options: { readonly run: string; readonly proposal: string; readonly batch: string },
): void {
  const at = Date.now();
  const { binding, journal } = admitAndDispatchInitial(store, parentPlan, {
    run: options.run,
    key: "parent-key",
    capId: "author",
    at,
  });
  const firstRequest = journal.read(options.run).cut.request;
  if (firstRequest === undefined) {
    throw new Error("Expected author.plan request");
  }
  const fields = { proposal: options.proposal, batch: options.batch };
  const receipt = { request: firstRequest, application: "author:1", outcome: "planned", fields };
  journal.commit(options.run, REVISION_DISPATCHED, { at, input: { kind: "receipt", receipt } });
  journal.commit(options.run, REVISION_ANSWERED, { at, input: { kind: "reduce" } });
  journal.commit(options.run, REVISION_CLOSED, { at, input: { kind: "dispatch", binding } });
}

export {
  admitAndDispatchInitial,
  advanceParentToSentAttachment,
  buildChildAndParentPlans,
  REVISION_ANSWERED,
  REVISION_CLOSED,
  REVISION_DISPATCHED,
  STEPS_RUN,
};
