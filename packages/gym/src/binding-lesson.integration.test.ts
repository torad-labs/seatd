import { expect, test } from "bun:test";
import { advanceMonitors, initialMonitors, uncertifiedMonitors } from "@seatd/program/monitor";
import { compileProgram, type ProgramPlan, verifyBatch, verifyReactions } from "@seatd/program/reactions";
import {
  AGENT_BINDING_LESSON_SCRIPT,
  LEAKY_AGENT_BINDING_SCRIPT,
  UNCONFINED_BUILDER_BINDING_SCRIPT,
} from "./_binding-lesson-fixtures.ts";
import {
  MULTI_POLICY_AUTO_LESSON_SCRIPT,
  SINGLE_POLICY_UNION_LESSON_SCRIPT,
} from "./_binding-policy-fixtures.ts";
import { transition } from "./_exercise.ts";
import { authorGymProgram } from "./_organism-fixtures.ts";
import { type LessonPlan, lessonAttachment } from "./gym.ts";

type TransitionOutcome = ReturnType<typeof transition>;

interface AgentRolloutSteps {
  readonly started: TransitionOutcome;
  readonly ready: TransitionOutcome;
  readonly firstTurn: TransitionOutcome;
  readonly advanced: TransitionOutcome;
  readonly worldDone: TransitionOutcome;
  readonly verified: TransitionOutcome;
  readonly agentFailed: TransitionOutcome;
}

function stepAgentRollout(built: LessonPlan): AgentRolloutSteps {
  const rules = [...built.source.reducers, ...built.source.rules];
  const started = transition({ rules }, built.source.initial, "program.started", { subject: "case-clip-1" });
  const ready = transition({ rules }, started.state, "ready", {
    promptText: "transcribe turn 1",
    turnHint: "spoken-greeting",
  });
  const firstTurn = transition({ rules }, ready.state, "agentResponded", { reply: "hello world" });
  const advanced = transition({ rules }, firstTurn.state, "advanced", {
    promptText: "transcribe turn 2",
    turnHint: "spoken-farewell",
  });
  const secondTurn = transition({ rules }, advanced.state, "agentResponded", { reply: "goodbye" });
  const worldDone = transition({ rules }, secondTurn.state, "done", {
    transcript: "hello world / goodbye",
    exactPrompt: "greet then part",
  });
  const verified = transition({ rules }, worldDone.state, "verified", { score: 1 });
  const agentFailed = transition({ rules }, ready.state, "agentFailed", { reason: "timeout" });
  return { started, ready, firstTurn, advanced, worldDone, verified, agentFailed };
}

function evaluateSealedAgentMonitors(plan: ProgramPlan): {
  readonly uncertifiedOnPass: readonly string[];
  readonly uncertifiedOnFail: readonly string[];
} {
  const monitors = plan.specs ?? [];
  const running = advanceMonitors(monitors, initialMonitors(monitors), {
    event: "program.started",
    payload: {},
  });
  const certified = advanceMonitors(monitors, running, { event: "verified", payload: { score: 1 } });
  const failed = advanceMonitors(monitors, running, {
    event: "agentFailed",
    payload: { reason: "timeout" },
  });
  return {
    uncertifiedOnPass: uncertifiedMonitors(monitors, certified),
    uncertifiedOnFail: uncertifiedMonitors(monitors, failed),
  };
}

test("Binding-first environment and auto-wired cap.agent interactive lesson drive relaxed world step/done turns into sealed examiner grading", () => {
  const built = authorGymProgram<LessonPlan>(AGENT_BINDING_LESSON_SCRIPT);
  const plan = compileProgram(built.source, built.objective);
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
  expect(verifyBatch(plan, built.batch)).toEqual(built.batch);
  expect(JSON.parse(lessonAttachment(built).proposal).name).toBe("agent-interactive-lesson");
  expect(plan.caps?.map((entry) => entry.id)).toEqual([
    "judge",
    "memoryClient",
    "simBuilder",
    "simWorld",
    "student",
    "trainerSvc",
  ]);
  expect(plan.caps?.find((entry) => entry.id === "student")).toMatchObject({ mode: "partitioned" });
  expect(plan.caps?.find((entry) => entry.id === "memoryClient")).toMatchObject({
    kind: "service",
    serviceId: "trainerSvc",
    namespace: "hearing-v8",
    lease: "request",
    actions: ["lookup"],
  });
  const rollout = stepAgentRollout(built);
  expect(rollout.started.intent).toMatchObject({
    kind: "request",
    action: "reset",
    reads: { subject: "subject" },
    onExit: [{ action: "cleanup", cap: "simWorld", reads: { subject: "subject" } }],
  });
  expect(rollout.ready.state).toMatchObject({
    promptText: "transcribe turn 1",
    turnHint: "spoken-greeting",
  });
  expect(rollout.ready.intent).toEqual({
    kind: "request",
    action: "student.respond",
    cap: "student",
    reads: { promptText: "promptText", turnHint: "turnHint" },
  });
  expect(rollout.firstTurn.intent).toEqual({
    kind: "request",
    action: "step",
    reads: { subject: "subject", reply: "reply" },
  });
  expect(rollout.advanced.intent).toMatchObject({ kind: "request", action: "student.respond" });
  expect(rollout.worldDone.intent).toEqual({
    kind: "request",
    action: "judge.grade",
    cap: "judge",
    reads: { subject: "subject", transcript: "transcript", exactPrompt: "exactPrompt" },
  });
  expect(rollout.verified.intent).toEqual({ kind: "stop", disposition: "success" });
  expect(rollout.agentFailed.intent).toEqual({ kind: "stop", disposition: "failure" });

  const monitorVerdicts = evaluateSealedAgentMonitors(plan);
  expect(monitorVerdicts.uncertifiedOnPass).toEqual([]);
  expect(monitorVerdicts.uncertifiedOnFail).not.toEqual([]);
});

interface SinglePolicyRolloutSteps {
  readonly badReady: TransitionOutcome;
  readonly goodReady: TransitionOutcome;
  readonly turnMenu: TransitionOutcome;
  readonly repeatedObs: TransitionOutcome;
  readonly invalidClosed: TransitionOutcome;
}

function stepSinglePolicyRollout(singlePolicyLesson: LessonPlan): SinglePolicyRolloutSteps {
  const singleRules = [...singlePolicyLesson.source.reducers, ...singlePolicyLesson.source.rules];
  const badReady = transition({ rules: singleRules }, singlePolicyLesson.source.initial, "ready", {
    cell: "A1",
    epoch: "e1",
    observationVersion: "v1",
    goalAlreadyMet: true,
  });
  const goodReady = transition({ rules: singleRules }, singlePolicyLesson.source.initial, "ready", {
    cell: "A1",
    epoch: "e1",
    observationVersion: "v1",
    goalAlreadyMet: false,
  });
  const turnMenu = transition({ rules: singleRules }, goodReady.state, "navigator.turn", {});
  const repeatedObs = transition({ rules: singleRules }, turnMenu.state, "advanced", {
    cell: "A1",
    epoch: "e1",
    observationVersion: "v1",
  });
  const invalidClosed = transition({ rules: singleRules }, turnMenu.state, "closed", {
    epoch: "other",
    observationVersion: "v2",
    evidence: "forged",
  });
  return { badReady, goodReady, turnMenu, repeatedObs, invalidClosed };
}

test("auto-wires single-policy fenced literal-union worlds and multi-policy unfenced worlds without manual participantRules", () => {
  const singlePolicyLesson = authorGymProgram<LessonPlan>(SINGLE_POLICY_UNION_LESSON_SCRIPT);
  const singlePlan = compileProgram(singlePolicyLesson.source, singlePolicyLesson.objective);
  expect(verifyReactions(JSON.parse(JSON.stringify(singlePlan)), singlePlan.objective)).toEqual(singlePlan);
  expect(singlePlan.objective.policy?.rule).toBe("pickDirection");

  const single = stepSinglePolicyRollout(singlePolicyLesson);
  expect(single.badReady.intent).toEqual({ kind: "emit", port: "lesson.observationRejected" });
  expect(single.goodReady.state.cell).toBe("A1");
  expect(single.goodReady.intent).toEqual({ kind: "emit", port: "navigator.turn" });
  expect(single.turnMenu.intent).toMatchObject({
    kind: "choose",
    port: "pickDirection.menu",
    context: ["cell"],
    options: {
      left: {
        kind: "request",
        action: "step",
        reads: { subject: "subject", epoch: "epoch", observationVersion: "observationVersion" },
        payload: { move: { op: "lit", value: "left" } },
      },
      right: {
        kind: "request",
        action: "step",
        reads: { subject: "subject", epoch: "epoch", observationVersion: "observationVersion" },
        payload: { move: { op: "lit", value: "right" } },
      },
    },
  });
  expect(single.repeatedObs.intent).toEqual({ kind: "emit", port: "lesson.observationRejected" });
  expect(single.invalidClosed.intent).toEqual({ kind: "emit", port: "lesson.observationRejected" });
});

test("auto-wires multi-policy interactive lesson turns into capability and HTTP runners", () => {
  const multiPolicyLesson = authorGymProgram<LessonPlan>(MULTI_POLICY_AUTO_LESSON_SCRIPT);
  const multiPlan = compileProgram(multiPolicyLesson.source, multiPolicyLesson.objective);
  expect(verifyReactions(JSON.parse(JSON.stringify(multiPlan)), multiPlan.objective)).toEqual(multiPlan);
  expect(multiPlan.objective.policies?.map((entry) => entry.rule)).toEqual([
    "chooseFollowup",
    "chooseOpening",
  ]);
  const multiRules = [...multiPolicyLesson.source.reducers, ...multiPolicyLesson.source.rules];
  const openingChoice = transition({ rules: multiRules }, multiPolicyLesson.source.initial, "ready", {
    stage: "init",
    hint: "none",
  });
  expect(openingChoice.intent).toMatchObject({
    kind: "choose",
    port: "chooseOpening.menu",
    context: ["stage"],
    options: {
      fast: { kind: "request", action: "apply", payload: { strategy: { op: "lit", value: "fast" } } },
      deep: { kind: "request", action: "apply", payload: { strategy: { op: "lit", value: "deep" } } },
    },
  });
  const followupChoice = transition({ rules: multiRules }, openingChoice.state, "advanced", {
    stage: "mid",
    hint: "inspect-logs",
  });
  expect(followupChoice.intent).toMatchObject({
    kind: "choose",
    port: "chooseFollowup.menu",
    context: ["hint"],
  });
});

test("rejects Binding participants that read sealed examiner fields and unconfined Binding builders", () => {
  expect(() => authorGymProgram(LEAKY_AGENT_BINDING_SCRIPT)).toThrow(
    "Sealed examiner field forbidden for participant student: heldOutRows",
  );
  expect(() => authorGymProgram(UNCONFINED_BUILDER_BINDING_SCRIPT)).toThrow(
    "Builder builder requires isolate confinement",
  );
});
