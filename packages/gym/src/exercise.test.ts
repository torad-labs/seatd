import { expect, test } from "bun:test";
import { advanceMonitors, initialMonitors, uncertifiedMonitors } from "@seatd/workflow/monitor";
import {
  type CheckObjective,
  type Endpoint,
  on,
  program,
  reduce,
  type SpecMonitor,
  spec,
} from "@seatd/workflow/program";
import { compileProgram, verifyReactions } from "@seatd/workflow/reactions";
import {
  type EnvironmentDescriptor,
  environment,
  exercise,
  prepare,
  type Receipt,
  reduceTrials,
  type Slot,
  type Trial,
  trials,
  wrapExercise,
} from "./gym.ts";

const TIMEOUT_MS = 10_000;
const CLEANUP_MS = 500;
const BROWSE_THRESHOLD = 90;
const GAIN_THRESHOLD = 10;
const MAX_ROUNDS = 4;

function makeEndpoint(id: string, actions: readonly string[]): Endpoint {
  return {
    template: { id, cwd: "/work", workspace: "isolated", argv: [id], adapter: id },
    catalog: { adapter: id, revision: "v1" },
    actions,
    cleanupMs: CLEANUP_MS,
  };
}

function makeSealedMonitor(): SpecMonitor {
  return spec("examiner", {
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
}

function makeSchoolEnv(): EnvironmentDescriptor {
  return environment("school-env", {
    participant: {
      id: "student",
      kind: "pipe-agent",
      endpoint: makeEndpoint("student", ["propose"]),
      reads: ["subject", "remaining"],
    },
    world: {
      id: "practice-world",
      kind: "pipe-tool",
      mode: "exclusive",
      endpoint: makeEndpoint("practice-world", ["reset", "step"]),
      resetAction: "reset",
    },
    services: [
      { id: "trainer-svc", revision: "t1", capacity: 2, queue: 4, actions: ["learn", "seed", "examine"] },
    ],
    examiner: {
      id: "examiner",
      sealedFields: ["heldOutRows"],
      sealedActions: ["certify"],
      monitor: makeSealedMonitor(),
      routes: [{ action: "seed", intercept: "learn" }],
    },
    budget: { maxActions: 16, timeoutMs: TIMEOUT_MS },
  });
}

const threeTrials: readonly Trial[] = [
  { id: "slot-0", caseId: "find-order", attempt: "1", seed: "s0", worldVersion: "w1", evidenceVersion: "e1" },
  { id: "slot-1", caseId: "edit-field", attempt: "1", seed: "s1", worldVersion: "w1", evidenceVersion: "e1" },
  {
    id: "slot-2",
    caseId: "reload-verify",
    attempt: "1",
    seed: "s2",
    worldVersion: "w1",
    evidenceVersion: "e1",
  },
];

function receiptFor(slot: Slot, reward: number): Receipt {
  return {
    ...slot,
    evidence: `trace:${slot.id}`,
    observationVersion: "2",
    end: "terminated",
    cleaned: true,
    reward,
  };
}

const examReports = [
  {
    checkpoint: "W2",
    clean: 79,
    damaged: 0,
    transfer: [
      { student: 62, reference: 60 },
      { student: 65, reference: 60 },
    ],
    expected: "continuing",
  },
  {
    checkpoint: "W3",
    clean: 93,
    damaged: 0,
    transfer: [
      { student: 64, reference: 60 },
      { student: 67, reference: 60 },
    ],
    expected: "continuing",
  },
  {
    checkpoint: "W4",
    clean: 94,
    damaged: 0,
    transfer: [
      { student: 73, reference: 60 },
      { student: 71, reference: 60 },
    ],
    expected: "passed",
  },
] as const;

test("manifest-order trials reduce 1/0/1 and reject duplicate third receipt", () => {
  const work = trials("warmups", { trials: threeTrials, concurrency: 2, maxSteps: 3, timeoutMs: TIMEOUT_MS });
  const [first, second, third] = work.batch.slots;
  if (!(first && second && third)) {
    throw new Error("Expected three slots");
  }
  const r0 = receiptFor(first, 1);
  const r1 = receiptFor(second, 0);
  const r2 = receiptFor(third, 1);

  expect(reduceTrials(work, [r2, r0, r1])).toEqual([r0, r1, r2]);
  expect(() => reduceTrials(work, [r0, r1, r1])).toThrow("Expected one receipt per trial");
});

test("transfer-gain exercise monitor keeps W3 continuing and certifies W4 graduation", () => {
  const work = trials("curriculum", {
    trials: threeTrials,
    concurrency: 2,
    maxSteps: 4,
    timeoutMs: TIMEOUT_MS,
  });
  const campaign = exercise("browser-school", {
    environment: makeSchoolEnv(),
    trials: work,
    minBrowseClean: BROWSE_THRESHOLD,
    minTransferGain: GAIN_THRESHOLD,
    maxRounds: MAX_ROUNDS,
  });

  const plan = compileProgram(campaign.source, campaign.objective);
  expect(plan.version).toBe(2);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), campaign.objective)).toEqual(plan);

  const monitors = [campaign.monitor];
  let state = advanceMonitors(monitors, initialMonitors(monitors), { event: "program.started", payload: {} });
  expect(state).toMatchObject({ examiner: { state: "checking" } });

  for (const report of examReports) {
    state = advanceMonitors(monitors, state, {
      event: "exam.reported",
      payload: {
        checkpoint: report.checkpoint,
        clean: report.clean,
        damaged: report.damaged,
        transfer: report.transfer,
      },
    });
    expect(state).toMatchObject({ examiner: { state: report.expected } });
  }
  expect(uncertifiedMonitors(monitors, state)).toEqual([]);
});

test("prepare mode and wrapExercise compile cleanly as unified v2 plans", () => {
  const prep = prepare("dataset-prep", {
    source: "cases.v1",
    split: "train",
    seed: "master-42",
    timeoutMs: TIMEOUT_MS,
    endpoint: makeEndpoint("prep-runner", ["prepare"]),
  });
  expect(compileProgram(prep.source, prep.objective).version).toBe(2);

  const reviewFragment = program({
    name: "review",
    initial: { subject: "" },
    reducers: [reduce({ id: "pin", when: "program.started" }, { subject: "subject" })],
    rules: [
      on({ id: "run", when: "program.started" }, ({ request }) => request("reset", { subject: "subject" })),
      on({ id: "done", when: "closed" }, ({ stop }) => stop("success")),
      on({ id: "bad", when: "unclean" }, ({ stop }) => stop("failure")),
    ],
  });
  const wrapped = wrapExercise("review-trial", {
    participant: reviewFragment,
    world: {
      id: "fixture-world",
      kind: "pipe-tool",
      mode: "exclusive",
      endpoint: makeEndpoint("fixture-world", ["reset"]),
    },
    examiner: {
      id: "examiner",
      sealedFields: ["answerKey"],
      sealedActions: ["certify"],
      monitor: makeSealedMonitor(),
    },
    proofEvent: "closed",
    action: "reset",
    timeoutMs: TIMEOUT_MS,
    effects: {
      reset: { cap: "fixture-world", input: { subject: "string" }, outcomes: { closed: {}, unclean: {} } },
    },
  });
  const wrappedObjective: CheckObjective = wrapped.objective;
  const wrappedPlan = compileProgram(wrapped.source, wrappedObjective);
  expect(wrappedPlan.version).toBe(2);
  expect(wrappedPlan.specs?.[0]?.isSealed).toBe(true);
});
