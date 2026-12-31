const ROLE_PREAMBLE = `
import { cap, reduce } from "@seatd/program/program";
import { expr } from "@seatd/program/expr";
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
  actions: {
    runDrill: {
      input: { focus: "string" },
      outcomes: { drillDone: { gain: "number" }, drillFailed: {} },
    },
  },
});
`;

const TYPED_BRANCH_ORGANISM_SCRIPT: string = `${ROLE_PREAMBLE}
const checkpointGate = cap.program("checkpointGate", {
  cmd: ["/bin/fast-gate"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    check: {
      input: { era: "number", playbookJson: "string", checkpointPath: "string" },
      outcomes: {
        gateClean: { score: "number", isTargetMet: "boolean" },
        gateStalled: { gap: "string", triesPath: "string" },
      },
    },
  },
});
const metricExaminer = cap.program("metricExaminer", {
  cmd: ["/bin/examiner"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    certify: {
      input: {
        era: "number",
        child: "string",
        checkpointPath: "string",
        valLoss: "number",
        lossGain: "number",
        note: { kind: "nullable", of: "string" },
      },
      outcomes: { certified: { isPromoted: "boolean" } },
    },
  },
});
const org = organism("typed-branch-org", {
  cwd: "/workspace/org",
  fastGate: checkpointGate,
  architect,
  examiner: metricExaminer,
  childEnvelope: { caps: [drillWorker] },
  branchOutcomeShape: {
    checkpointPath: "string",
    valLoss: "number",
    note: { kind: "nullable", of: "string" },
  },
  extraInitial: { baselineLoss: 1, lossGain: 0 },
  extraReducers: [
    reduce(
      { id: "compute-loss-gain", when: "branchDone" },
      {},
      { compute: { lossGain: expr.sub(expr.state("baselineLoss"), expr.event("valLoss")) } },
    ),
  ],
  budget: { maxEras: 2, timeoutMs: 120_000 },
});
await Bun.write(Bun.stdout, JSON.stringify(org));
`;

const UNMAPPED_EXAMINER_INPUT_SCRIPT: string = `${ROLE_PREAMBLE}
const badExaminer = cap.program("badExaminer", {
  cmd: ["/bin/examiner"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    certify: {
      input: { era: "number", child: "string", unmappedMetric: "number" },
      outcomes: { certified: { isPromoted: "boolean" } },
    },
  },
});
organism("bad-examiner-org", {
  cwd: "/workspace/org",
  fastGate,
  architect,
  examiner: badExaminer,
  childEnvelope: { caps: [drillWorker] },
});
`;

const UNMAPPED_GATE_INPUT_SCRIPT: string = `${ROLE_PREAMBLE}
const badGate = cap.program("badGate", {
  cmd: ["/bin/gate"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    check: {
      input: { era: "number", unmappedFlag: "boolean" },
      outcomes: { gateClean: { isTargetMet: "boolean" }, gateStalled: { gap: "string" } },
    },
  },
});
organism("bad-gate-org", {
  cwd: "/workspace/org",
  fastGate: badGate,
  architect,
  examiner,
  childEnvelope: { caps: [drillWorker] },
});
`;

const UNMAPPED_ARCHITECT_INPUT_SCRIPT: string = `${ROLE_PREAMBLE}
const badArchitect = cap.program("badArchitect", {
  cmd: ["/bin/architect"],
  cwd: "/workspace/org",
  io: "jsonl",
  actions: {
    synthesize: {
      input: { era: "number", unmappedHint: "string" },
      outcomes: { topologyProposed: { childProposal: "string" } },
    },
  },
});
organism("bad-architect-org", {
  cwd: "/workspace/org",
  fastGate,
  architect: badArchitect,
  examiner,
  childEnvelope: { caps: [drillWorker] },
});
`;

export {
  TYPED_BRANCH_ORGANISM_SCRIPT,
  UNMAPPED_ARCHITECT_INPUT_SCRIPT,
  UNMAPPED_EXAMINER_INPUT_SCRIPT,
  UNMAPPED_GATE_INPUT_SCRIPT,
};
