import { type Controller, cap, on, program, reduce } from "@seatd/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { MULTI_POLICY_PEER } from "./_multi-policy-peer.ts";

const CHILD_LIMIT = 3;
const CHILD_TIMEOUT_MS = 15_000;
const PARENT_LIMIT = 4;
const PARENT_TIMEOUT_MS = 30_000;
const EXTENSION_MAX_ACTIONS = 6;
const RESERVE_MS = 1000;
const BATCH_MAX_ACTIONS = 8;

function makeGraderBinding(
  capId: string,
  actionName: string,
  options: { readonly home: string; readonly label: string; readonly role: string },
): ReturnType<typeof cap.program> {
  const outcomeShape = {
    subject: "string",
    code: "string",
    suite: "string",
    inputTokens: "number",
    outputTokens: "number",
  } as const;
  return cap.program(capId, {
    cmd: [process.execPath, MULTI_POLICY_PEER, "grader"],
    cwd: options.home,
    io: "jsonl",
    actions: { [actionName]: { input: { subject: "string" }, outcomes: { graded: outcomeShape } } },
    signals: [
      {
        on: "graded",
        issuer: capId,
        suite: "auto@1",
        label: options.label,
        translate: { ok: "pass", err: "fail" },
        values: { pass: 1, fail: 0 },
        credit: { via: "operation.decision", role: options.role, policy: "isolated@1" },
      },
    ],
  });
}

function compileAttachedChildPlan(home: string): ProgramPlan {
  const childTool = makeGraderBinding("childGrader", "gradeChild", {
    home,
    label: "childGrade@1",
    role: "child-solver",
  });
  return compileProgram(
    program({
      name: "attached-child",
      caps: [childTool],
      limit: CHILD_LIMIT,
      timeoutMs: CHILD_TIMEOUT_MS,
      policy: {
        rule: "childPick",
        role: "child-solver",
        checkpoint: "child-jev-1",
        visible: ["task"],
        limit: 1,
        mode: "model",
        runner: { kind: "jsonl", cmd: [process.execPath, MULTI_POLICY_PEER, "solve-policy"], cwd: home },
      },
      initial: { task: "subtask" },
      reducers: [reduce({ id: "pinTask", when: "program.started" }, { task: "subject" })],
      rules: [
        on({ id: "childPick", when: "program.started", chooses: ["childMove"] }, ({ chooseMenu, request }) =>
          chooseMenu("childMove", {
            context: ["task"],
            options: {
              solve: request("childGrader.gradeChild", { subject: "task" }),
              retry: request("childGrader.gradeChild", { subject: "task" }),
            },
          }),
        ),
        on({ id: "childDone", when: "graded" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

function parentAttachmentRules(): readonly Controller[] {
  return [
    on({ id: "beginChild", when: "program.started", attaches: ["subtaskPort"] }, ({ attach }) =>
      attach("subtaskPort", { proposal: "childPlanJson" }),
    ),
    on({ id: "parentPick", when: "completed", chooses: ["parentMove"] }, ({ chooseMenu, request }) =>
      chooseMenu("parentMove", {
        context: ["goal"],
        options: {
          solve: request("parentGrader.gradeParent", { subject: "goal" }),
          fallback: request("parentGrader.gradeParent", { subject: "goal" }),
        },
      }),
    ),
    on({ id: "childRefused", when: "refused" }, ({ stop }) => stop("failure")),
    on({ id: "parentDone", when: "graded" }, ({ stop }) => stop("success")),
  ];
}

function compileParentWithChildPlan(home: string): ProgramPlan {
  const childPlan = compileAttachedChildPlan(home);
  const parentTool = makeGraderBinding("parentGrader", "gradeParent", {
    home,
    label: "parentGrade@1",
    role: "parent-solver",
  });
  return compileProgram(
    program({
      name: "parent-with-child",
      caps: [parentTool],
      limit: PARENT_LIMIT,
      timeoutMs: PARENT_TIMEOUT_MS,
      policy: {
        rule: "parentPick",
        role: "parent-solver",
        checkpoint: "parent-jev-1",
        visible: ["goal"],
        limit: 1,
        mode: "model",
        runner: { kind: "jsonl", cmd: [process.execPath, MULTI_POLICY_PEER, "solve-policy"], cwd: home },
      },
      extension: {
        maxProposals: 2,
        maxActions: EXTENSION_MAX_ACTIONS,
        maxChildren: 2,
        maxDepth: 1,
        ports: [
          {
            id: "subtaskPort",
            child: childPlan.objective,
            actions: ["childGrader.gradeChild", "gradeChild"],
            reserveMs: RESERVE_MS,
          },
        ],
      },
      effects: {
        subtaskPort: {
          input: { proposal: "string" },
          outcomes: { completed: {}, refused: { reason: "string" } },
        },
      },
      initial: { goal: "root", childPlanJson: JSON.stringify(childPlan) },
      reducers: [reduce({ id: "pinGoal", when: "program.started" }, { goal: "subject" })],
      rules: parentAttachmentRules(),
    }),
  );
}

interface AttachedSignalsFixture {
  readonly parentPlanPath: string;
  readonly batchManifestPath: string;
}

async function buildAttachedSignalsCliFixture(home: string): Promise<AttachedSignalsFixture> {
  const parentPlan = compileParentWithChildPlan(home);
  const parentPlanPath = `${home}/parent-signals-plan.json`;
  const batchManifestPath = `${home}/signals-batch.json`;
  await Bun.write(parentPlanPath, JSON.stringify(parentPlan));
  await Bun.write(
    batchManifestPath,
    JSON.stringify({
      version: 1,
      capacity: 2,
      maxActions: BATCH_MAX_ACTIONS,
      slots: [
        { id: "slot-a", subject: "unit-a" },
        { id: "slot-b", subject: "unit-b" },
      ],
      completion: {},
    }),
  );
  return { parentPlanPath, batchManifestPath };
}

export { buildAttachedSignalsCliFixture };
