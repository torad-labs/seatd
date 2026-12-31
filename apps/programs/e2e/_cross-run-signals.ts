import { type Controller, cap, on, program, reduce } from "@seatd/program";
import { compileProgram, type Extension, type ProgramPlan } from "@seatd/program/reactions";
import { ARCHITECT_ROLE, CROSS_RUN_PEER } from "./_cross-run-signals-peer.ts";
import { architectPolicy } from "./_cross-run-signals-plans.ts";

const CHILD_LIMIT = 4;
const PARENT_LIMIT = 6;
const CHILD_TIMEOUT_MS = 15_000;
const PARENT_TIMEOUT_MS = 45_000;
const EXTENSION_MAX_ACTIONS = 24;
const BATCH_MAX_ACTIONS = 8;
const RESERVE_MS = 1000;

function compileIsolatedChildPlan(home: string, capId: string, label: string): ProgramPlan {
  const grader = cap.program(capId, {
    cmd: [process.execPath, CROSS_RUN_PEER, "evaluator"],
    cwd: home,
    io: "jsonl",
    actions: {
      grade: {
        input: { subject: "string" },
        outcomes: { graded: { subject: "string", code: "string", suite: "string" } },
      },
    },
    signals: [
      {
        on: "graded",
        issuer: capId,
        suite: "isolated@1",
        label,
        translate: { ok: "pass", err: "fail" },
        values: { pass: 1, fail: 0 },
        credit: { via: "operation.decision", role: ARCHITECT_ROLE, policy: "isolated@1" },
      },
    ],
  });
  return compileProgram(
    program({
      name: `${capId}-leaf`,
      caps: [grader],
      limit: CHILD_LIMIT,
      timeoutMs: CHILD_TIMEOUT_MS,
      initial: { unit: "default" },
      reducers: [reduce({ id: "pinUnit", when: "program.started" }, { unit: "subject" })],
      rules: [
        on({ id: "runGrade", when: "program.started" }, ({ request }) =>
          request(`${capId}.grade`, { subject: "unit" }),
        ),
        on({ id: "done", when: "graded" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

function isolatedParentRules(): readonly Controller[] {
  return [
    on(
      { id: "pickBatch", when: "program.started", chooses: ["batchMove"], attaches: ["batchPort"] },
      ({ chooseMenu, attach, request }) =>
        chooseMenu("batchMove", {
          context: ["goal"],
          options: {
            launch: attach("batchPort", { proposal: "batchPlanJson", batch: "batchManifestJson" }),
            noop: request("anchor.noop", {}),
          },
        }),
    ),
    on(
      { id: "pickChild", when: "batchDone", chooses: ["childMove"], attaches: ["childPort"] },
      ({ chooseMenu, attach }) =>
        chooseMenu("childMove", {
          context: ["goal"],
          options: {
            launch: attach("childPort", { proposal: "childPlanJson" }),
            alt: attach("childPort", { proposal: "childPlanJson" }),
          },
        }),
    ),
    on({ id: "onAnchorReady", when: "ready" }, ({ stop }) => stop("failure")),
    on({ id: "onBatchRefused", when: "batchRefused" }, ({ stop }) => stop("failure")),
    on({ id: "onChildRefused", when: "childRefused" }, ({ stop }) => stop("failure")),
    on({ id: "onChildDone", when: "childDone" }, ({ stop }) => stop("success")),
  ];
}

function isolatedExtension(batchChild: ProgramPlan, singleChild: ProgramPlan): Extension {
  return {
    maxProposals: 4,
    maxActions: EXTENSION_MAX_ACTIONS,
    maxChildren: 4,
    maxDepth: 1,
    ports: [
      {
        id: "batchPort",
        child: batchChild.objective,
        actions: ["batchEval.grade", "grade"],
        reserveMs: RESERVE_MS,
      },
      {
        id: "childPort",
        child: singleChild.objective,
        actions: ["childEval.grade", "grade"],
        reserveMs: RESERVE_MS,
      },
    ],
  };
}

function compileIsolatedParentPlan(
  home: string,
  options: { readonly isLearningAllowed: boolean },
): ProgramPlan {
  const anchor = cap.program("anchor", {
    cmd: [process.execPath, CROSS_RUN_PEER, "evaluator"],
    cwd: home,
    io: "jsonl",
    actions: { noop: { input: {}, outcomes: { ready: {} } } },
  });
  const batchChild = compileIsolatedChildPlan(home, "batchEval", "batchOutcome@1");
  const singleChild = compileIsolatedChildPlan(home, "childEval", "childOutcome@1");
  const batchManifest = {
    version: 1,
    capacity: 2,
    maxActions: BATCH_MAX_ACTIONS,
    slots: [
      { id: "slot-1", subject: "trial-1" },
      { id: "slot-2", subject: "trial-2" },
    ],
    completion: {},
  };
  return compileProgram(
    program({
      name: "cross-run-isolated-parent",
      caps: [anchor],
      limit: PARENT_LIMIT,
      timeoutMs: PARENT_TIMEOUT_MS,
      policies: [
        architectPolicy(home, "pickBatch", {
          visible: ["goal"],
          isLearningAllowed: options.isLearningAllowed,
        }),
        architectPolicy(home, "pickChild", {
          visible: ["goal"],
          isLearningAllowed: options.isLearningAllowed,
        }),
      ],
      extension: isolatedExtension(batchChild, singleChild),
      effects: {
        batchPort: {
          input: { proposal: "string", batch: "string" },
          outcomes: { batchDone: {}, batchRefused: { reason: "string" } },
        },
        childPort: {
          input: { proposal: "string" },
          outcomes: { childDone: {}, childRefused: { reason: "string" } },
        },
      },
      initial: {
        goal: "campaign",
        batchPlanJson: JSON.stringify(batchChild),
        batchManifestJson: JSON.stringify(batchManifest),
        childPlanJson: JSON.stringify(singleChild),
      },
      reducers: [reduce({ id: "pinGoal", when: "program.started" }, { goal: "subject" })],
      rules: isolatedParentRules(),
    }),
  );
}

export { compileIsolatedParentPlan };
