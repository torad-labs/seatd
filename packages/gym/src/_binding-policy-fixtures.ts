const SINGLE_POLICY_UNION_LESSON_SCRIPT: string = `
import { cap } from "@seatd/program/program";
import { environment, lesson, trials } from "./gym.ts";

const fencedWorld = cap.program("gridWorld", {
  cmd: ["bun", "grid-world.ts"],
  cwd: "/work/grid",
  io: "jsonl",
  actions: {
    reset: {
      input: { subject: "string" },
      outcomes: {
        ready: {
          cell: "string",
          epoch: "string",
          observationVersion: "string",
          goalAlreadyMet: "boolean",
        },
        unclean: {},
      },
    },
    step: {
      input: {
        subject: "string",
        move: {
          kind: "union",
          variants: [
            { kind: "literal", value: "left" },
            { kind: "literal", value: "right" },
          ],
        },
        epoch: "string",
        observationVersion: "string",
      },
      outcomes: {
        advanced: {
          cell: "string",
          epoch: "string",
          observationVersion: "string",
        },
        closed: {
          evidence: "string",
          observationVersion: "string",
          end: "string",
          epoch: "string",
        },
        interrupted: {},
      },
    },
  },
});

const judge = cap.program("gridJudge", {
  cmd: ["bun", "grid-judge.ts"],
  cwd: "/work/grid",
  io: "jsonl",
  actions: {
    grade: {
      input: { subject: "string", evidence: "string" },
      outcomes: {
        verified: { reward: "number" },
        rejected: { reason: "string" },
      },
    },
  },
});

const env = environment("single-policy-grid", {
  participant: {
    id: "navigator",
    kind: "policy",
    policy: {
      rule: "pickDirection",
      role: "navigator",
      checkpoint: "nav-v1",
      visible: ["cell"],
      limit: 4,
      mode: "model",
      runner: { kind: "jsonl", cmd: ["nav-runner"] },
    },
  },
  world: fencedWorld,
  examiner: judge,
  budget: { maxActions: 24, timeoutMs: 15_000 },
});

const built = lesson("single-policy-lesson", {
  mode: "interactive",
  environment: env,
  trials: trials("grid-trials", {
    concurrency: 1,
    maxSteps: 3,
    timeoutMs: 10_000,
    trials: [
      { id: "g-0", caseId: "maze-1", attempt: "1", seed: "s0", worldVersion: "v1", evidenceVersion: "e1" },
    ],
  }),
});

await Bun.write(Bun.stdout, JSON.stringify(built));
`;

const MULTI_POLICY_AUTO_LESSON_SCRIPT: string = `
import { cap } from "@seatd/program/program";
import { environment, lesson, trials } from "./gym.ts";

const simWorld = cap.program("routeWorld", {
  cmd: ["bun", "route-world.ts"],
  cwd: "/work/route",
  io: "jsonl",
  actions: {
    reset: {
      input: { subject: "string" },
      outcomes: { ready: { stage: "string", hint: "string" }, unclean: {} },
    },
    apply: {
      input: { subject: "string", strategy: "string" },
      outcomes: {
        advanced: { stage: "string", hint: "string" },
        done: { outcomeSummary: "string" },
        interrupted: {},
      },
    },
  },
});

const policyService = cap.service("policySvc", {
  access: "shared",
  cmd: ["bun", "policy-svc.ts"],
  cwd: "/work/route",
  io: "jsonl",
  revision: "p1",
  capacity: 1,
  queue: 4,
  actions: {
    decide: { input: {}, outcomes: { decided: { option: "string" } } },
  },
});

const judge = cap.program("routeJudge", {
  cmd: ["bun", "route-judge.ts"],
  cwd: "/work/route",
  io: "jsonl",
  actions: {
    grade: {
      input: { subject: "string", outcomeSummary: "string" },
      outcomes: { certified: { passed: "boolean" }, failedGrade: { reason: "string" } },
    },
  },
});

const env = environment("auto-multi-policy-env", {
  participant: {
    id: "routerStudent",
    kind: "policy",
    moves: ["fast", "deep"],
    policies: [
      {
        rule: "chooseOpening",
        role: "planner",
        checkpoint: "planner-v1",
        visible: ["stage"],
        limit: 2,
        mode: "model",
        runner: { kind: "capability", cap: "policySvc" },
      },
      {
        rule: "chooseFollowup",
        role: "router",
        checkpoint: "router-v1",
        visible: ["hint"],
        limit: 4,
        mode: "shadow",
        runner: { kind: "http", url: "http://127.0.0.1:8123/decide" },
      },
    ],
  },
  world: simWorld,
  services: [policyService],
  examiner: judge,
  budget: { maxActions: 24, timeoutMs: 15_000 },
});

const built = lesson("auto-multi-policy-lesson", {
  mode: "interactive",
  environment: env,
  trials: trials("route-trials", {
    concurrency: 2,
    maxSteps: 3,
    timeoutMs: 10_000,
    trials: [
      { id: "r-0", caseId: "rc-0", attempt: "1", seed: "s0", worldVersion: "v1", evidenceVersion: "e1" },
    ],
  }),
});

await Bun.write(Bun.stdout, JSON.stringify(built));
`;

export { MULTI_POLICY_AUTO_LESSON_SCRIPT, SINGLE_POLICY_UNION_LESSON_SCRIPT };
