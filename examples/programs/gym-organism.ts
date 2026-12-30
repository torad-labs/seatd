/**
 * Declarative `@seatd/gym` `organism(...)` campaign:
 * - Compiles directly via `seatd check examples/programs/gym-organism.ts` or `seatd run ...`
 *   with zero custom `--modules` boilerplate.
 * - `fastGate.check` uses declarative transient `retry` (no bash `sleep` loops) and skips all
 *   LLM/agent overhead on clean eras (`0` reviewer, `0` architect, `0` child spawns).
 * - Stalled eras run fail-open `trainingReview` (with `sealedPaths` kernel-masked) and wake
 *   `architect.synthesize`, which proposes `.ts`-authored open-topology child programs (`tsProposal`)
 *   or parameterized subprograms (`instantiate`) and concurrent `cap.subprogram` practice loops.
 * - Every promotion is gated by the independent `isSealed: true` constitution and `examiner.certify`.
 */
import { cap } from "@seatd/program";
import { organism } from "@seatd/gym";

const WORKSPACE = "/workspace/hearing-organism";
const SEALED_EXAM = "/datasets/spoken-qa-confirm";
const EVIDENCE_DIR = "/workspace/hearing-organism/evidence";

const fastGate = cap.program("fastGate", {
  cmd: ["bun", "fast-gate.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  actions: {
    check: {
      input: { era: "number", playbookJson: "string" },
      outcomes: {
        gateClean: { score: "number", isTargetMet: "boolean" },
        gateStalled: { gap: "string", triesPath: "string", logsPath: "string" },
        gateTransientFailure: { reason: "string" },
      },
      retry: {
        maxAttempts: 3,
        backoffMs: 2_000,
        multiplier: 2,
        retryOutcomes: ["gateTransientFailure"],
      },
    },
  },
});

const architect = cap.program("architect", {
  cmd: ["bun", "topology-architect.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  actions: {
    synthesize: {
      input: {
        era: "number",
        gap: "string",
        reviewVerdict: "string",
        reviewProposedChange: "string",
        playbookJson: "string",
      },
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
  cmd: ["bun", "sealed-examiner.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  actions: {
    certify: {
      input: { era: "number", child: "string" },
      outcomes: { certified: { isPromoted: "boolean" } },
    },
  },
});

const trainerService = cap.service("trainer", {
  access: "shared",
  cmd: ["python", "-m", "hearing.trainer_service"],
  cwd: WORKSPACE,
  io: "jsonl",
  revision: "ear-v8",
  capacity: 1,
  queue: 16,
  actions: {
    trainStep: {
      input: { focus: "string" },
      outcomes: { stepApplied: { loss: "number" }, stepFailed: {} },
    },
  },
});

const worldDrill = cap.program("worldDrill", {
  cmd: ["bun", "world-drill.ts"],
  cwd: WORKSPACE,
  io: "jsonl",
  sandbox: { profile: "k3-world" },
  actions: {
    runEpisode: {
      input: { focus: "string" },
      outcomes: { episodeClosed: { exactPrompt: "string", score: "number" }, episodeFailed: {} },
    },
  },
});

export default organism("hearing-rsi-organism", {
  cwd: WORKSPACE,
  sealedPaths: [SEALED_EXAM],
  fastGate,
  review: {
    cwd: WORKSPACE,
    readOnlyFrom: [EVIDENCE_DIR],
    verdictOptions: ["capability-gap", "broken-env", "noise"],
  },
  architect,
  examiner,
  childEnvelope: {
    caps: [worldDrill, trainerService],
  },
  budget: {
    maxEras: 16,
    timeoutMs: 7 * 86_400_000,
    maxDepth: 2,
  },
});
