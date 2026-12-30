function authorGymProgram<T>(script: string): T {
  const child = Bun.spawnSync({
    cmd: [process.execPath, "-e", script],
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(child.stderr.toString());
  }
  return JSON.parse(child.stdout.toString());
}

const LESSON_AUTHOR_SCRIPT = `
import { reduce, spec } from "@seatd/program/program";
import { environment, lesson, trials } from "./gym.ts";
const sealedExamMonitor = spec("exam-seal", {
  isSealed: true,
  observes: ["program.started", "verified", "rejected", "interrupted"],
  state: {},
  initial: "idle",
  successStates: ["certified"],
  states: {
    idle: { kind: "cold", on: { "program.started": "pending" } },
    pending: { kind: "hot", on: { verified: "certified", rejected: "failed", interrupted: "failed" } },
    certified: { kind: "cold" },
    failed: { kind: "cold" },
  },
});
const domainEnv = environment("hearing-world", {
  participant: {
    id: "student",
    kind: "pipe-agent",
    endpoint: {
      template: { id: "student", cwd: "/tmp", workspace: "isolated", argv: ["student"], adapter: "pipe-agent:acp", io: "agent" },
      catalog: { adapter: "agent-turn:acp", revision: "3" },
      actions: ["prompt"],
      cleanupMs: 500,
    },
  },
  world: {
    id: "audioWorld",
    kind: "pipe-tool",
    mode: "partitioned",
    episodeAction: "runClip",
    endpoint: {
      template: { id: "audioWorld", cwd: "/tmp", workspace: "isolated", argv: ["world"], adapter: "jsonl", io: "jsonl" },
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      actions: ["runClip"],
      cleanupMs: 500,
    },
  },
  services: [],
  examiner: {
    id: "judge",
    sealedFields: ["answerKey"],
    sealedActions: ["judge.peek"],
    monitor: sealedExamMonitor,
    endpoint: {
      template: { id: "judge", cwd: "/tmp", workspace: "isolated", argv: ["judge"], adapter: "jsonl", io: "jsonl" },
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      actions: ["verify", "peek"],
      cleanupMs: 500,
    },
  },
  budget: { maxActions: 16, timeoutMs: 20_000 },
});
const trialPlan = trials("hearing-batch", {
  concurrency: 4,
  maxSteps: 3,
  timeoutMs: 15_000,
  trials: [
    { id: "clip-1", caseId: "c1", attempt: "1", seed: "s1", worldVersion: "v1", evidenceVersion: "e1" },
    { id: "clip-2", caseId: "c2", attempt: "1", seed: "s2", worldVersion: "v1", evidenceVersion: "e1" },
  ],
});
const graded = lesson("hearing-native-graded", {
  mode: "native",
  environment: domainEnv,
  trials: trialPlan,
  initial: { exactPrompt: "", transcript: "", threshold: 0.85 },
  schema: { input: { threshold: "number" }, closed: { exactPrompt: "string", transcript: "string" } },
  participantReducers: [
    reduce({ id: "capture-prompt", when: "closed" }, { exactPrompt: "exactPrompt", transcript: "transcript" }),
  ],
  grading: {
    action: "verify",
    input: { subject: "string", exactPrompt: "string", transcript: "string" },
    passOutcome: "verified",
    passShape: { score: "number" },
    failOutcome: "rejected",
  },
});
await Bun.write(Bun.stdout, JSON.stringify(graded));
`;

const ORGANISM_ROLES_PREAMBLE = `
import { cap } from "@seatd/program/program";
import { organism } from "./gym.ts";
const fastGate = cap.program("fastGate", {
  cmd: ["/bin/fast-gate"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    check: {
      input: { era: "number", playbookJson: "string" },
      outcomes: {
        gateClean: { score: "number", isTargetMet: "boolean" },
        gateStalled: { gap: "string", triesPath: "string" },
      },
    },
  },
});
const architect = cap.program("architect", {
  cmd: ["/bin/architect"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    synthesize: {
      input: { era: "number", gap: "string", reviewVerdict: "string", playbookJson: "string" },
      outcomes: {
        topologyProposed: {
          childProposal: "string",
          childBatch: "string",
          loopProposal: "string",
          loopId: "string",
          candidateLabel: "string",
        },
      },
    },
  },
});
const examiner = cap.program("examiner", {
  cmd: ["/bin/examiner"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    certify: {
      input: { era: "number", child: "string" },
      outcomes: { certified: { isPromoted: "boolean" } },
    },
  },
});
const drillWorker = cap.program("drillWorker", {
  cmd: ["/bin/drill"],
  cwd: "/workspace/org",
  io: "jsonl",
  sandbox: { profile: "k3-strict" },
  actions: {
    runDrill: {
      input: { focus: "string" },
      outcomes: { drillDone: { gain: "number" }, drillFailed: {} },
    },
  },
});
`;

const ORGANISM_AUTHOR_SCRIPT: string = `${ORGANISM_ROLES_PREAMBLE}
const org = organism("hearing-organism", {
  cwd: "/workspace/org",
  sealedPaths: ["/datasets/confirm-sealed"],
  fastGate,
  review: {
    cwd: "/workspace/org",
    readOnlyFrom: ["/workspace/org/evidence"],
    verdictOptions: ["capability-gap", "noise"],
  },
  architect,
  examiner: { capability: examiner, sealedActions: ["drillWorker.cheat"] },
  childEnvelope: { caps: [drillWorker] },
  budget: { maxEras: 2, timeoutMs: 120_000 },
});
await Bun.write(Bun.stdout, JSON.stringify(org));
`;

const LEAKY_ORGANISM_SCRIPT: string = `${ORGANISM_ROLES_PREAMBLE}
organism("leaky-org", {
  cwd: "/workspace/org",
  fastGate,
  architect,
  examiner,
  childEnvelope: { caps: [drillWorker, examiner] },
});
`;

const SERVICE_AND_LESSON_ORG_SCRIPT: string = `${ORGANISM_ROLES_PREAMBLE}
import { spec } from "@seatd/program/program";
import { environment, lesson, trials } from "./gym.ts";
const confinedArchitect = cap.program("architect", {
  cmd: ["/bin/architect"],
  cwd: "/workspace/org",
  io: "jsonl",
  sandbox: { profile: "k3-arch" },
  actions: {
    synthesize: {
      input: { era: "number", gap: "string", reviewVerdict: "string", playbookJson: "string" },
      outcomes: {
        topologyProposed: {
          childProposal: "string",
          childBatch: "string",
          loopProposal: "string",
          loopId: "string",
          candidateLabel: "string",
        },
      },
    },
  },
});
const trainerSvc = cap.service("trainerSvc", {
  access: "shared",
  revision: "r1",
  capacity: 2,
  queue: 8,
  cmd: ["/bin/trainer"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    stepTrain: {
      input: { subject: "string" },
      outcomes: { trained: {} },
    },
  },
});
const episodeWorld = cap.program("episodeWorld", {
  cmd: ["/bin/world"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    episode: {
      input: { subject: "string", focus: "string" },
      outcomes: {
        closed: { evidence: "string", observationVersion: "string", end: "string" },
        interrupted: {},
      },
    },
  },
});
const serviceOnlyOrg = organism("svc-only-org", {
  cwd: "/workspace/org",
  sealedPaths: ["/datasets/confirm-sealed"],
  fastGate,
  architect: confinedArchitect,
  examiner,
  childEnvelope: { caps: [trainerSvc] },
  budget: { maxEras: 2, timeoutMs: 120_000 },
});
const org = organism("svc-org", {
  cwd: "/workspace/org",
  sealedPaths: ["/datasets/confirm-sealed"],
  fastGate,
  architect: confinedArchitect,
  examiner,
  childEnvelope: { caps: [episodeWorld, trainerSvc] },
  budget: { maxEras: 2, timeoutMs: 120_000 },
});
const subEnv = environment("sub-env", {
  participant: { id: "p", kind: "policy" },
  world: {
    id: "episodeWorld",
    kind: "pipe-tool",
    mode: "exclusive",
    episodeAction: "episode",
    endpoint: episodeWorld.declaration.endpoint,
  },
  services: [],
  examiner: {
    id: "localJudge",
    sealedFields: [],
    sealedActions: [],
    monitor: spec("local-seal", {
      isSealed: true,
      observes: ["program.started", "closed", "interrupted"],
      state: {},
      initial: "idle",
      successStates: ["done"],
      states: {
        idle: { kind: "cold", on: { "program.started": "pending" } },
        pending: { kind: "hot", on: { closed: "done", interrupted: "failed" } },
        done: { kind: "cold" },
        failed: { kind: "cold" },
      },
    }),
  },
  budget: { maxActions: 4, timeoutMs: 5000 },
});
const lessonChild = lesson("drill-lesson", {
  mode: "native",
  environment: subEnv,
  trials: trials("t", {
    concurrency: 1,
    maxSteps: 1,
    timeoutMs: 4000,
    trials: [{ id: "s1", caseId: "c1", attempt: "1", seed: "0", worldVersion: "v1", evidenceVersion: "e1" }],
  }),
  schema: { input: { focus: "string" } },
  initial: { focus: "turn-commit" },
});
await Bun.write(Bun.stdout, JSON.stringify({ org, serviceOnlyOrg, lessonChild }));
`;

export {
  authorGymProgram,
  LEAKY_ORGANISM_SCRIPT,
  LESSON_AUTHOR_SCRIPT,
  ORGANISM_AUTHOR_SCRIPT,
  SERVICE_AND_LESSON_ORG_SCRIPT,
};
