import { expect, test } from "bun:test";
import { on } from "@seatd/program/program";
import { compileProgram, type Policy, verifyReactions } from "@seatd/program/reactions";
import { authored, transition } from "./_exercise.ts";
import {
  authoredEnvironmentError,
  makeEndpoint,
  makeSealedMonitor,
  TIMEOUT_MS,
  threeTrials,
} from "./_lesson.ts";
import { assertParticipantBoundary } from "./boundary.ts";
import { environment, type LessonPlan, trials } from "./gym.ts";

const ENV_MAX_ACTIONS = 12;
const MAX_STEPS = 3;
const SMALL_MAX_ACTIONS = 8;

const firstPolicy: Policy = {
  rule: "chooseFirst",
  role: "planner",
  checkpoint: "planner-v1",
  visible: ["stage"],
  limit: 2,
  mode: "model",
  runner: { kind: "jsonl", cmd: ["planner-peer"] },
};

const secondPolicy: Policy = {
  rule: "chooseFollowup",
  role: "router",
  checkpoint: "router-v1",
  visible: ["hint"],
  limit: 2,
  mode: "shadow",
  runner: { kind: "http", url: "http://127.0.0.1:8123/decide" },
};

function makeMultiPolicyEnvironment(policies: readonly Policy[]): ReturnType<typeof environment> {
  return environment("multi-policy-gym", {
    participant: {
      id: "student",
      kind: "policy",
      policies,
      reads: ["stage", "hint"],
    },
    world: {
      id: "practice-world",
      kind: "pipe-tool",
      mode: "exclusive",
      endpoint: makeEndpoint("practice-world", ["reset", "step", "cleanup"], {
        provider: "isolate",
        profile: "sandbox-v1",
        hasBrokerFd: true,
      }),
      resetAction: "reset",
      cleanupAction: "cleanup",
    },
    services: [],
    examiner: {
      id: "examiner",
      sealedFields: ["heldOutRows"],
      sealedActions: ["certify"],
      monitor: makeSealedMonitor(),
    },
    budget: { maxActions: ENV_MAX_ACTIONS, timeoutMs: TIMEOUT_MS },
  });
}

test("interactive lesson lowers participant.policies governing multiple distinct choose rules", () => {
  const env = makeMultiPolicyEnvironment([secondPolicy, firstPolicy]);
  const work = trials("multi-policy-trials", {
    trials: threeTrials.slice(0, 2),
    concurrency: 2,
    maxSteps: MAX_STEPS,
    timeoutMs: TIMEOUT_MS,
  });
  const stepReadsFast = {
    subject: "subject",
    epoch: "epoch",
    observationVersion: "observationVersion",
    move: "fastAct",
  };
  const stepReadsDeep = {
    subject: "subject",
    epoch: "epoch",
    observationVersion: "observationVersion",
    move: "deepAct",
  };
  const built = authored<LessonPlan>("lesson", "multi-policy-lesson", {
    mode: "interactive",
    environment: env,
    trials: work,
    initial: { stage: "open", hint: "none", fastAct: "fast", deepAct: "deep" },
    schema: { stepInput: { move: "string" } },
    participantRules: [
      on({ id: "chooseFirst", when: "ready", chooses: ["m1"] }, ({ chooseMenu, request }) =>
        chooseMenu("m1", {
          context: ["stage"],
          options: { fast: request("step", stepReadsFast), deep: request("step", stepReadsDeep) },
        }),
      ),
      on({ id: "chooseFollowup", when: "advanced", chooses: ["m2"] }, ({ chooseMenu, request }) =>
        chooseMenu("m2", {
          context: ["hint"],
          options: { fast: request("step", stepReadsFast), deep: request("step", stepReadsDeep) },
        }),
      ),
    ],
  });
  const plan = compileProgram(built.source, built.objective);
  expect(plan.objective.policies?.map((entry) => entry.rule)).toEqual(["chooseFirst", "chooseFollowup"]);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  const rules = [...built.source.reducers, ...built.source.rules];
  expect(
    transition({ rules }, built.source.initial, "closed", { epoch: "other", observationVersion: "v2" })
      .intent,
  ).toEqual({ kind: "emit", port: "lesson.observationRejected" });
});

test("rejects sealed examiner fields in participant.policies and simultaneous policy+policies", () => {
  const leakyRule = on({ id: "leakyTeardown", when: "ready" }, ({ request, onExit }) =>
    request(
      "step",
      { move: "move" },
      { onExit: [onExit("cleanup", { lateReads: { leak: "heldOutRows" } })] },
    ),
  );
  expect(() =>
    assertParticipantBoundary([leakyRule], {
      proofEvent: "verified",
      sealedFields: ["heldOutRows"],
      sealedActions: ["certify"],
    }),
  ).toThrow("Participant rule leakyTeardown cannot read sealed field: heldOutRows");

  const leakyPolicy: Policy = { ...firstPolicy, visible: ["heldOutRows"] };
  const baseWorld = {
    id: "world",
    kind: "pipe-tool" as const,
    mode: "exclusive" as const,
    endpoint: makeEndpoint("world", ["reset", "step"]),
  };
  const baseExaminer = {
    id: "examiner",
    sealedFields: ["heldOutRows"],
    sealedActions: [],
    monitor: makeSealedMonitor(),
  };
  const leakyErr = authoredEnvironmentError("leaky-policies", {
    participant: { id: "student", kind: "policy", policies: [leakyPolicy] },
    world: baseWorld,
    services: [],
    examiner: baseExaminer,
    budget: { maxActions: SMALL_MAX_ACTIONS, timeoutMs: TIMEOUT_MS },
  });
  expect(leakyErr).toContain("Sealed examiner field forbidden");

  const bothErr = authoredEnvironmentError("both-policy-fields", {
    participant: { id: "student", kind: "policy", policy: firstPolicy, policies: [secondPolicy] },
    world: baseWorld,
    services: [],
    examiner: baseExaminer,
    budget: { maxActions: SMALL_MAX_ACTIONS, timeoutMs: TIMEOUT_MS },
  });
  expect(bothErr).toContain("either policy or policies");
});

test("auto-wires participant.policies into ready and advanced chooseMenu rules without manual participantRules", () => {
  const env = makeMultiPolicyEnvironment([firstPolicy, secondPolicy]);
  const work = trials("auto-multi-policy-trials", {
    trials: threeTrials.slice(0, 2),
    concurrency: 2,
    maxSteps: MAX_STEPS,
    timeoutMs: TIMEOUT_MS,
  });
  const built = authored<LessonPlan>("lesson", "auto-multi-policy-lesson", {
    mode: "interactive",
    environment: env,
    trials: work,
    moves: ["fast", "deep"],
  });
  const plan = compileProgram(built.source, built.objective);
  expect(plan.objective.policies?.map((entry) => entry.rule)).toEqual(["chooseFirst", "chooseFollowup"]);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  const rules = [...built.source.reducers, ...built.source.rules];
  expect(
    transition({ rules }, built.source.initial, "closed", { epoch: "other", observationVersion: "v2" })
      .intent,
  ).toEqual({ kind: "emit", port: "lesson.observationRejected" });
});
