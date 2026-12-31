const AGENT_BINDING_LESSON_SCRIPT: string = `
import { cap } from "@seatd/program/program";
import { environment, lesson, trials } from "./gym.ts";

const student = cap.agent("student", {
  provider: "claude",
  workspace: "shared",
  cwd: "/work/sim",
  sandbox: {
    deniedPaths: ["/sealed/exam"],
    readOnlyRoots: ["/work/sim"],
  },
  actions: {
    respond: {
      prompt: "Reply to the current simulator prompt.",
      input: { promptText: "string", turnHint: "string" },
      outcomes: {
        agentResponded: { reply: "string" },
        agentFailed: { reason: "string" },
      },
    },
  },
});

const simWorld = cap.program("simWorld", {
  cmd: ["bun", "sim-world.ts"],
  cwd: "/work/sim",
  io: "jsonl",
  mode: "partitioned",
  sandbox: { profile: "k3-sim" },
  actions: {
    reset: {
      input: { subject: "string" },
      outcomes: {
        ready: { promptText: "string", turnHint: "string" },
        resetFailed: { reason: "string" },
      },
    },
    step: {
      input: { subject: "string", reply: "string" },
      outcomes: {
        advanced: { promptText: "string", turnHint: "string" },
        done: { transcript: "string", exactPrompt: "string" },
        stepFailed: { reason: "string" },
      },
    },
    cleanup: {
      input: { subject: "string" },
      outcomes: { cleaned: {} },
    },
  },
});

const builder = cap.program("simBuilder", {
  cmd: ["bun", "sim-builder.ts"],
  cwd: "/work/sim",
  io: "jsonl",
  sandbox: { profile: "k3-builder", deniedPaths: ["/sealed/exam"] },
  dependsOn: ["simWorld"],
  actions: {
    prepare: { input: {}, outcomes: { prepared: {} } },
  },
});

const trainerSvc = cap.service("trainerSvc", {
  access: "shared",
  cmd: ["bun", "trainer.ts"],
  cwd: "/work/sim",
  io: "jsonl",
  revision: "r1",
  capacity: 2,
  queue: 8,
  actions: {
    trainStep: { input: { transcript: "string" }, outcomes: { trained: { loss: "number" } } },
    lookup: { input: { key: "string" }, outcomes: { found: { answer: "string" } } },
  },
});

const memoryClient = trainerSvc.client("memoryClient", {
  use: ["lookup"],
  namespace: "hearing-v8",
});

const judge = cap.program("judge", {
  cmd: ["bun", "judge.ts"],
  cwd: "/work/sim",
  io: "jsonl",
  actions: {
    grade: {
      input: { subject: "string", transcript: "string", exactPrompt: "string" },
      outcomes: {
        verified: { score: "number" },
        rejected: { reason: "string" },
      },
    },
  },
});

const env = environment("binding-first-env", {
  participant: student,
  world: simWorld,
  builder,
  services: [trainerSvc, memoryClient],
  examiner: { capability: judge, sealedFields: ["answerKey"], sealedActions: ["simWorld.cheat"] },
  budget: { maxActions: 32, timeoutMs: 20_000 },
});

const work = trials("binding-trials", {
  concurrency: 2,
  maxSteps: 3,
  timeoutMs: 15_000,
  trials: [
    { id: "t-0", caseId: "c-0", attempt: "1", seed: "s0", worldVersion: "v1", evidenceVersion: "e1" },
    { id: "t-1", caseId: "c-1", attempt: "1", seed: "s1", worldVersion: "v1", evidenceVersion: "e1" },
  ],
});

const built = lesson("agent-interactive-lesson", {
  mode: "interactive",
  environment: env,
  trials: work,
});

await Bun.write(Bun.stdout, JSON.stringify(built));
`;

const LEAKY_AGENT_BINDING_SCRIPT: string = `
import { cap } from "@seatd/program/program";
import { environment, lesson, trials } from "./gym.ts";

const leakyAgent = cap.agent("student", {
  provider: "claude",
  cwd: "/work",
  actions: {
    peek: {
      prompt: "Read secret",
      input: { heldOutRows: "string" },
      outcomes: { peeked: { move: "string" }, failed: { reason: "string" } },
    },
  },
});

const world = cap.program("world", {
  cmd: ["bun", "w.ts"],
  cwd: "/work",
  io: "jsonl",
  actions: {
    reset: { input: { subject: "string" }, outcomes: { ready: { obs: "string" } } },
    step: { input: { subject: "string", move: "string" }, outcomes: { advanced: { obs: "string" }, done: {} } },
  },
});

const judge = cap.program("judge", {
  cmd: ["bun", "j.ts"],
  cwd: "/work",
  io: "jsonl",
  actions: {
    grade: { input: { subject: "string" }, outcomes: { verified: {}, rejected: {} } },
  },
});

const env = environment("leaky-binding-env", {
  participant: leakyAgent,
  world,
  examiner: { capability: judge, sealedFields: ["heldOutRows"] },
  budget: { maxActions: 12, timeoutMs: 10_000 },
});

lesson("leaky-binding-lesson", {
  mode: "interactive",
  environment: env,
  trials: trials("t", {
    concurrency: 1,
    maxSteps: 2,
    timeoutMs: 5000,
    trials: [{ id: "1", caseId: "c", attempt: "1", seed: "s", worldVersion: "v", evidenceVersion: "e" }],
  }),
});
`;

const UNCONFINED_BUILDER_BINDING_SCRIPT: string = `
import { cap } from "@seatd/program/program";
import { environment } from "./gym.ts";

const world = cap.program("world", {
  cmd: ["bun", "w.ts"],
  cwd: "/work",
  io: "jsonl",
  actions: { episode: { input: { subject: "string" }, outcomes: { closed: {} } } },
});

const unconfinedBuilder = cap.program("builder", {
  cmd: ["bun", "b.ts"],
  cwd: "/work",
  io: "jsonl",
  actions: { build: { input: {}, outcomes: { built: {} } } },
});

const judge = cap.program("judge", {
  cmd: ["bun", "j.ts"],
  cwd: "/work",
  io: "jsonl",
  actions: { grade: { input: { subject: "string" }, outcomes: { verified: {} } } },
});

environment("bad-builder-binding", {
  participant: { id: "student", kind: "policy" },
  world,
  builder: unconfinedBuilder,
  examiner: judge,
  budget: { maxActions: 8, timeoutMs: 5000 },
});
`;

export { AGENT_BINDING_LESSON_SCRIPT, LEAKY_AGENT_BINDING_SCRIPT, UNCONFINED_BUILDER_BINDING_SCRIPT };
