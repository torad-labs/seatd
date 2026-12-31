import { cap, on, program, reduce } from "@seatd/program";
import { compileProgram, type Policy, type ProgramPlan } from "@seatd/program/reactions";
import { ARCHITECT_CHECKPOINT, ARCHITECT_ROLE, CROSS_RUN_PEER } from "./_cross-run-signals-peer.ts";

const CHILD_LIMIT = 4;
const PARENT_LIMIT = 6;
const CHILD_TIMEOUT_MS = 15_000;
const PARENT_TIMEOUT_MS = 45_000;
const EXTENSION_MAX_ACTIONS = 24;
const RESERVE_MS = 1000;

function architectPolicy(
  home: string,
  ruleId: string,
  options: { readonly visible: readonly string[]; readonly isLearningAllowed?: boolean },
): Policy {
  return {
    rule: ruleId,
    role: ARCHITECT_ROLE,
    checkpoint: ARCHITECT_CHECKPOINT,
    visible: options.visible,
    limit: 1,
    mode: "model",
    ...(options.isLearningAllowed !== undefined && { learning: options.isLearningAllowed }),
    runner: { kind: "jsonl", cmd: [process.execPath, CROSS_RUN_PEER, "policy"], cwd: home },
  };
}

function compileSharedChildPlan(home: string): ProgramPlan {
  const sharedEvaluator = cap.program("sharedEval", {
    cmd: [process.execPath, CROSS_RUN_PEER, "evaluator"],
    cwd: home,
    io: "jsonl",
    actions: {
      gradeShared: {
        input: { subject: "string", contributor: "string" },
        outcomes: {
          sharedGraded: { subject: "string", contributor: "string", code: "string", suite: "string" },
        },
      },
    },
    signals: [
      {
        on: "sharedGraded",
        issuer: "sharedEval",
        suite: "shared@1",
        label: "sharedOutcome@1",
        translate: { ok: "pass", err: "fail" },
        values: { pass: 1, fail: 0 },
        credit: {
          via: "operation.decision",
          role: ARCHITECT_ROLE,
          policy: "shared@1",
          weights: { $subject: 1, $contributor: 1 },
        },
      },
    ],
  });
  return compileProgram(
    program({
      name: "shared-child",
      caps: [sharedEvaluator],
      limit: CHILD_LIMIT,
      timeoutMs: CHILD_TIMEOUT_MS,
      policy: architectPolicy(home, "childRefine", { visible: ["refined"] }),
      initial: { refined: "refined-draft", baseRef: "base-draft" },
      rules: [
        on(
          { id: "childRefine", when: "program.started", chooses: ["refineMove"] },
          ({ chooseMenu, request }) =>
            chooseMenu("refineMove", {
              context: ["refined"],
              options: {
                primary: request("sharedEval.gradeShared", { subject: "refined", contributor: "baseRef" }),
                secondary: request("sharedEval.gradeShared", { subject: "refined", contributor: "baseRef" }),
              },
            }),
        ),
        on({ id: "childDone", when: "sharedGraded" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

function compileSharedParentChildPlan(home: string): ProgramPlan {
  const childPlan = compileSharedChildPlan(home);
  const prep = cap.program("prep", {
    cmd: [process.execPath, CROSS_RUN_PEER, "evaluator"],
    cwd: home,
    io: "jsonl",
    actions: {
      proposeBase: {
        input: {},
        outcomes: { proposed: { subject: "string", code: "string", suite: "string" } },
      },
    },
  });
  return compileProgram(
    program({
      name: "cross-run-shared-parent",
      caps: [prep],
      limit: PARENT_LIMIT,
      timeoutMs: PARENT_TIMEOUT_MS,
      policy: architectPolicy(home, "parentDraft", { visible: ["goal"] }),
      extension: {
        maxProposals: 2,
        maxActions: EXTENSION_MAX_ACTIONS,
        maxChildren: 2,
        maxDepth: 1,
        ports: [
          {
            id: "sharedPort",
            child: childPlan.objective,
            actions: ["sharedEval.gradeShared", "gradeShared"],
            reserveMs: RESERVE_MS,
          },
        ],
      },
      effects: {
        sharedPort: {
          input: { proposal: "string" },
          outcomes: { sharedDone: {}, sharedRefused: { reason: "string" } },
        },
      },
      initial: { goal: "shared-goal", childPlanJson: JSON.stringify(childPlan) },
      rules: [
        on(
          { id: "parentDraft", when: "program.started", chooses: ["draftMove"] },
          ({ chooseMenu, request }) =>
            chooseMenu("draftMove", {
              context: ["goal"],
              options: {
                primary: request("prep.proposeBase", {}),
                secondary: request("prep.proposeBase", {}),
              },
            }),
        ),
        on({ id: "launchChild", when: "proposed", attaches: ["sharedPort"] }, ({ attach }) =>
          attach("sharedPort", { proposal: "childPlanJson" }),
        ),
        on({ id: "onSharedRefused", when: "sharedRefused" }, ({ stop }) => stop("failure")),
        on({ id: "onSharedDone", when: "sharedDone" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

function compileTransferChildPlan(home: string): ProgramPlan {
  const panelCap = cap.program("transferPanel", {
    cmd: [process.execPath, CROSS_RUN_PEER, "evaluator"],
    cwd: home,
    io: "jsonl",
    actions: {
      assessTransfer: {
        input: { subject: "string", decisionId: "string", operation: "string" },
        outcomes: {
          assessed: {
            subject: "string",
            code: "string",
            suite: "string",
            split: "string",
            comparison: "string",
          },
        },
      },
    },
    signals: [
      {
        on: "assessed",
        issuer: "transferPanel",
        suite: "transfer@1",
        label: "curriculumGain@1",
        translate: { complete: "covered" },
        values: { covered: 1 },
        credit: { via: "operation.decision", role: ARCHITECT_ROLE, policy: "transfer@1" },
      },
    ],
  });
  return compileProgram(
    program({
      name: "transfer-panel-child",
      caps: [panelCap],
      limit: CHILD_LIMIT,
      timeoutMs: CHILD_TIMEOUT_MS,
      initial: {
        recipe: "lesson-alpha",
        parentDecision: "pickTransfer:1",
        panelOperation: JSON.stringify(["transfer-panel-child", 0, "runPanel", 0]),
      },
      reducers: [reduce({ id: "pinRecipe", when: "program.started" }, { recipe: "subject" })],
      rules: [
        on({ id: "runPanel", when: "program.started" }, ({ request }) =>
          request("transferPanel.assessTransfer", {
            subject: "recipe",
            decisionId: "parentDecision",
            operation: "panelOperation",
          }),
        ),
        on({ id: "panelDone", when: "assessed" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

function compileTransferParentChildPlan(home: string): ProgramPlan {
  const childPlan = compileTransferChildPlan(home);
  const anchor = cap.program("anchor", {
    cmd: [process.execPath, CROSS_RUN_PEER, "evaluator"],
    cwd: home,
    io: "jsonl",
    actions: { noop: { input: {}, outcomes: { ready: {} } } },
  });
  return compileProgram(
    program({
      name: "cross-run-transfer-parent",
      caps: [anchor],
      limit: PARENT_LIMIT,
      timeoutMs: PARENT_TIMEOUT_MS,
      policy: architectPolicy(home, "pickTransfer", { visible: ["recipe"] }),
      extension: {
        maxProposals: 2,
        maxActions: EXTENSION_MAX_ACTIONS,
        maxChildren: 2,
        maxDepth: 1,
        ports: [
          {
            id: "transferPort",
            child: childPlan.objective,
            actions: ["transferPanel.assessTransfer", "assessTransfer"],
            reserveMs: RESERVE_MS,
          },
        ],
      },
      effects: {
        transferPort: {
          input: { proposal: "string" },
          outcomes: { transferDone: {}, transferRefused: { reason: "string" } },
        },
      },
      initial: { recipe: "lesson-alpha", childPlanJson: JSON.stringify(childPlan) },
      reducers: [reduce({ id: "pinParentRecipe", when: "program.started" }, { recipe: "subject" })],
      rules: [
        on(
          {
            id: "pickTransfer",
            when: "program.started",
            chooses: ["transferMove"],
            attaches: ["transferPort"],
          },
          ({ chooseMenu, attach, request }) =>
            chooseMenu("transferMove", {
              context: ["recipe"],
              options: {
                evaluate: attach("transferPort", { proposal: "childPlanJson" }),
                noop: request("anchor.noop", {}),
              },
            }),
        ),
        on({ id: "onAnchorReady", when: "ready" }, ({ stop }) => stop("failure")),
        on({ id: "onTransferRefused", when: "transferRefused" }, ({ stop }) => stop("failure")),
        on({ id: "onTransferDone", when: "transferDone" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

export { architectPolicy, compileSharedParentChildPlan, compileTransferParentChildPlan };
