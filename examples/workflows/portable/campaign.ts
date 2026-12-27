import {
  capture,
  environment,
  lesson,
  type LessonPlan,
  trials,
} from "@seatd/gym";
import { spec } from "@seatd/program";

const SWITCHES = 2;
const TIMEOUT_MS = 20_000;
const CLEANUP_MS = 5000;

function makeCampaign(): LessonPlan {
  const worldEndpoint = {
    template: { id: "bench", cwd: "/", workspace: "shared" as const, argv: ["bun", "world.ts", "--lesson"], io: "jsonl" as const, adapter: "jsonl" },
    catalog: { adapter: "seatd:jsonl", revision: "1" },
    actions: ["reset", "step"],
    cleanupMs: CLEANUP_MS,
  };
  const examinerMonitor = spec("examiner", {
    observes: ["program.started", "closed", "unclean", "interrupted"],
    state: { isVerified: false },
    initial: "idle",
    successStates: ["verified"],
    isSealed: true,
    states: {
      idle: { kind: "cold", on: { "program.started": "awaiting" } },
      awaiting: {
        kind: "hot",
        on: {
          closed: { to: "verified", patch: { isVerified: { op: "lit", value: true } } },
          unclean: "failed",
          interrupted: "failed",
        },
      },
      verified: { kind: "cold" },
      failed: { kind: "cold" },
    },
  });
  const env = environment("portable-school", {
    participant: {
      id: "student",
      kind: "policy",
      reads: ["subject"],
    },
    world: {
      id: "bench-world",
      kind: "pipe-tool",
      mode: "exclusive",
      endpoint: worldEndpoint,
      resetAction: "reset",
    },
    services: [
      {
        id: "trainer-svc",
        revision: "1",
        capacity: 1,
        queue: 2,
        actions: ["learn"],
      },
    ],
    examiner: {
      id: "examiner",
      sealedFields: ["answerKey"],
      sealedActions: ["certify"],
      monitor: examinerMonitor,
    },
    budget: { maxActions: 8, timeoutMs: TIMEOUT_MS },
  });
  const work = trials("lamp-curriculum", {
    trials: [
      {
        id: "slot-0",
        caseId: "switch-off",
        attempt: "1",
        seed: "off",
        worldVersion: "lamp.v1",
        evidenceVersion: "reading.v1",
      },
      {
        id: "slot-1",
        caseId: "switch-on",
        attempt: "1",
        seed: "on",
        worldVersion: "lamp.v1",
        evidenceVersion: "reading.v1",
      },
    ],
    concurrency: 1,
    maxSteps: SWITCHES,
    timeoutMs: TIMEOUT_MS,
  });
  return lesson("portable-campaign", {
    mode: "interactive",
    environment: env,
    trials: work,
    capture: capture(["decisions", "applied-actions", "receipts"]),
  });
}

export default makeCampaign();
