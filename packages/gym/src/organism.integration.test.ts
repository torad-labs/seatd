import { expect, test } from "bun:test";
import {
  compileProgram,
  inheritAutoSealedConfinement,
  mergedOpenSpecs,
  verifyBatch,
  verifyLink,
} from "@seatd/program/reactions";
import { transition } from "./_exercise.ts";
import {
  FENCED_CUSTOM_READY_SCRIPT,
  TAMPER_CLOSED_SCRIPT,
  TAMPER_FENCE_REDUCER_SCRIPT,
  TAMPER_GRADE_ACTION_SCRIPT,
  TAMPER_SEALED_REDUCER_SCRIPT,
} from "./_lesson-boundary-fixtures.ts";
import {
  TYPED_BRANCH_ORGANISM_SCRIPT,
  UNMAPPED_ARCHITECT_INPUT_SCRIPT,
  UNMAPPED_EXAMINER_INPUT_SCRIPT,
  UNMAPPED_GATE_INPUT_SCRIPT,
} from "./_organism-branch-fixtures.ts";
import {
  authorGymProgram,
  LEAKY_ORGANISM_SCRIPT,
  LESSON_AUTHOR_SCRIPT,
  ORGANISM_AUTHOR_SCRIPT,
  SERVICE_AND_LESSON_ORG_SCRIPT,
} from "./_organism-fixtures.ts";
import { type LessonPlan, lessonAttachment, type OrganismPlan } from "./gym.ts";

const EXPECTED_CAPACITY = 4;
const OVERRIDE_THRESHOLD = 0.95;
const CLEAN_SCORE = 0.96;
const RETURNED_VAL_LOSS = 0.35;
const EXPECTED_LOSS_GAIN = 0.65;
const SEALED_EXAMINER_ERROR = /Sealed organism capability "examiner"/u;

test("lesson supports partitioned isolated worlds, rich domain schemas, and sealed grading", () => {
  const gradedLesson = authorGymProgram<LessonPlan>(LESSON_AUTHOR_SCRIPT);
  const compiled = compileProgram(gradedLesson.source, gradedLesson.objective);
  expect(compiled.objective.contract?.proof).toBe("verified");
  expect(verifyBatch(compiled, gradedLesson.batch).capacity).toBe(EXPECTED_CAPACITY);

  const attached = lessonAttachment(gradedLesson, { threshold: OVERRIDE_THRESHOLD });
  expect(JSON.parse(attached.proposal).initial.threshold).toBe(OVERRIDE_THRESHOLD);
});

test("rejects participant rules and reducers that tamper with fences or sealed grading", () => {
  expect(() => authorGymProgram(TAMPER_CLOSED_SCRIPT)).toThrow("cannot override harness event: closed");
  expect(() => authorGymProgram(TAMPER_FENCE_REDUCER_SCRIPT)).toThrow(
    "cannot overwrite harness fence field: validObservation",
  );
  expect(() => authorGymProgram(TAMPER_SEALED_REDUCER_SCRIPT)).toThrow(
    "cannot read sealed field: heldOutRows",
  );
  expect(() => authorGymProgram(TAMPER_GRADE_ACTION_SCRIPT)).toThrow(
    "cannot invoke sealed action: examiner.grade",
  );
});

test("wraps custom participant step rules in the validObservation fence", () => {
  const customReady = authorGymProgram<LessonPlan>(FENCED_CUSTOM_READY_SCRIPT);
  const trial = { rules: [...customReady.source.reducers, ...customReady.source.rules] };
  expect(
    transition(trial, customReady.source.initial, "ready", {
      epoch: "e1",
      observationVersion: "v1",
      goalAlreadyMet: true,
    }).intent,
  ).toEqual({ kind: "emit", port: "lesson.observationRejected" });
});

test("organism enforces sealed constitution and contracts to zero agents on clean eras", () => {
  expect(() => authorGymProgram(LEAKY_ORGANISM_SCRIPT)).toThrow(SEALED_EXAMINER_ERROR);

  const org = authorGymProgram<OrganismPlan>(ORGANISM_AUTHOR_SCRIPT);
  expect(org.plan.scopes).toMatchObject([{ id: "loops.wakes", policy: "reject-duplicate" }]);
  const gateCap = org.plan.caps?.find((entry) => entry.id === "fastGate");
  const archCap = org.plan.caps?.find((entry) => entry.id === "architect");
  const examCap = org.plan.caps?.find((entry) => entry.id === "examiner");
  const expectedAutoMask = {
    provider: "isolate",
    profile: "sealed-paths",
    deniedPaths: ["/datasets/confirm-sealed"],
    network: "inherit",
  } as const;
  expect(
    gateCap?.kind !== "service" && gateCap?.kind !== "daemon-stream" && gateCap?.endpoint.confinement,
  ).toEqual(expectedAutoMask);
  expect(
    archCap?.kind !== "service" && archCap?.kind !== "daemon-stream" && archCap?.endpoint.confinement,
  ).toEqual(expectedAutoMask);
  expect(
    examCap?.kind !== "service" && examCap?.kind !== "daemon-stream" && examCap?.endpoint.confinement,
  ).toBeUndefined();

  const childGrant = org.objective.extension?.ports.find((entry) => entry.id === "evolveBranch");
  expect(childGrant?.deniedPaths).toEqual(["/datasets/confirm-sealed"]);
  expect(childGrant?.child.extension?.ports[0]?.deniedPaths).toEqual(["/datasets/confirm-sealed"]);
  const childDrillCap = childGrant?.child.caps?.find((entry) => entry.id === "drillWorker");
  expect(
    childDrillCap?.kind !== "service" &&
      childDrillCap?.kind !== "daemon-stream" &&
      childDrillCap?.endpoint.confinement,
  ).toEqual({
    provider: "isolate",
    profile: "k3-strict",
    deniedPaths: ["/datasets/confirm-sealed"],
  });
  expect(childGrant?.child.extension?.ports[0]?.id).toBe("nestedBranch1");

  const rules = [...org.source.reducers, ...org.source.rules];
  const started = transition({ rules }, org.source.initial, "program.started", { subject: "week-1" });
  expect(started.intent).toMatchObject({ kind: "request", action: "fastGate.check" });
  const afterClean = transition({ rules }, started.state, "gateClean", {
    score: CLEAN_SCORE,
    isTargetMet: true,
  });
  expect(afterClean.intent).toMatchObject({ kind: "request", action: "examiner.certify" });
  const graduated = transition({ rules }, afterClean.state, "certified", { isPromoted: true });
  expect(graduated.intent).toMatchObject({ kind: "stop", disposition: "graduated" });
});

test("organism expands through fail-open review and architect on stall and graduates playbook", () => {
  const org = authorGymProgram<OrganismPlan>(ORGANISM_AUTHOR_SCRIPT);
  const rules = [...org.source.reducers, ...org.source.rules];
  const started = transition({ rules }, org.source.initial, "program.started", { subject: "week-1" });
  const stalled = transition({ rules }, started.state, "gateStalled", {
    gap: "turn-commit",
    triesPath: "/workspace/org/evidence/tries",
  });
  expect(stalled.intent).toMatchObject({ kind: "request", action: "hearing-organism-reviewer.audit" });
  const reviewSkipped = transition({ rules }, stalled.state, "ReviewSkipped", {
    status: "skipped",
    reason: "timeout",
    detail: "none",
  });
  expect(reviewSkipped.intent).toMatchObject({ kind: "request", action: "architect.synthesize" });
  const proposed = transition({ rules }, reviewSkipped.state, "topologyProposed", {
    childProposal: '{"name":"drill"}',
    childBatch: "",
    loopProposal: "",
    loopId: "",
    candidateLabel: "turn-commit-gate-v1",
  });
  expect(proposed.intent).toMatchObject({ kind: "attach", port: "evolveBranch" });
  const branchDone = transition({ rules }, proposed.state, "branchDone", { child: "child:123" });
  expect(branchDone.intent).toMatchObject({ kind: "request", action: "examiner.certify" });
  const eraOnePromoted = transition({ rules }, branchDone.state, "certified", { isPromoted: true });
  expect(eraOnePromoted.state.graduatedPlaybook).toEqual(["turn-commit-gate-v1"]);
  expect(eraOnePromoted.state.playbookJson).toBe('["turn-commit-gate-v1"]');
  expect(eraOnePromoted.intent).toMatchObject({ kind: "request", action: "fastGate.check" });
});

test("organism masks sealedPaths on confined architect and service-only ports and verifies LessonPlan children", () => {
  const serviceAndLessonOrg = authorGymProgram<{
    readonly org: OrganismPlan;
    readonly serviceOnlyOrg: OrganismPlan;
    readonly lessonChild: LessonPlan;
  }>(SERVICE_AND_LESSON_ORG_SCRIPT);
  const archCap = serviceAndLessonOrg.org.plan.caps?.find((c) => c.id === "architect");
  expect(
    archCap?.kind !== "service" && archCap?.kind !== "daemon-stream" && archCap?.endpoint.confinement,
  ).toEqual({
    provider: "isolate",
    profile: "k3-arch",
    deniedPaths: ["/datasets/confirm-sealed"],
  });
  const svcOnlyPort = serviceAndLessonOrg.serviceOnlyOrg.objective.extension?.ports.find(
    (p) => p.id === "evolveBranch",
  );
  expect(svcOnlyPort?.deniedPaths).toEqual(["/datasets/confirm-sealed"]);
  expect(svcOnlyPort?.child.extension).toBeUndefined();
  expect(serviceAndLessonOrg.serviceOnlyOrg.objective.extension?.maxDepth).toBe(1);
  const port = serviceAndLessonOrg.org.objective.extension?.ports.find((p) => p.id === "evolveBranch");
  expect(port?.deniedPaths).toEqual(["/datasets/confirm-sealed"]);
  expect(port?.child.caps?.map((c) => c.id)).toEqual(["episodeWorld", "trainerSvc"]);
  expect(port?.child.extension?.ports[0]?.actions).toEqual(["episodeWorld.episode"]);
  expect(port?.child.extension?.ports[0]?.child.caps?.map((c) => c.id)).toEqual(["episodeWorld"]);
  const maskedEpisodeCap = port?.child.caps?.find((c) => c.id === "episodeWorld");
  expect(maskedEpisodeCap?.kind === "pipe-tool" && maskedEpisodeCap.endpoint.confinement).toEqual({
    provider: "isolate",
    profile: "sealed-paths",
    deniedPaths: ["/datasets/confirm-sealed"],
    network: "inherit",
  });
  const sealedSpecs = (port?.child.specs ?? []).filter((s) => s.isSealed === true);
  const { lessonChild } = serviceAndLessonOrg;
  const unmaskedPlan = compileProgram(
    { ...lessonChild.source, specs: mergedOpenSpecs(lessonChild.source.specs, sealedSpecs) ?? [] },
    { ...lessonChild.objective, specs: mergedOpenSpecs(lessonChild.objective.specs, sealedSpecs) ?? [] },
  );
  expect(() => verifyLink(serviceAndLessonOrg.org.plan, "evolveBranch", unmaskedPlan)).toThrow(
    "differs from port confinement or launch envelope",
  );
  if (!port) {
    throw new Error("Missing child port");
  }
  const hydratedPlan = compileProgram(
    {
      ...inheritAutoSealedConfinement(lessonChild.source, port.child),
      specs: mergedOpenSpecs(lessonChild.source.specs, sealedSpecs) ?? [],
    },
    {
      ...inheritAutoSealedConfinement(lessonChild.objective, port.child),
      specs: mergedOpenSpecs(lessonChild.objective.specs, sealedSpecs) ?? [],
    },
  );
  expect(verifyLink(serviceAndLessonOrg.org.plan, "evolveBranch", hydratedPlan).name).toBe("drill-lesson");
});

test("organism forwards custom branchOutcomeShape fields into reducers and examiner.certify", () => {
  const org = authorGymProgram<OrganismPlan>(TYPED_BRANCH_ORGANISM_SCRIPT);
  expect(org.plan.objective.contract?.effects.evolveBranch?.outcomes.branchDone).toEqual({
    child: "string",
    checkpointPath: "string",
    valLoss: "number",
    note: { kind: "nullable", of: "string" },
  });

  const rules = [...org.source.reducers, ...org.source.rules];
  const started = transition({ rules }, org.source.initial, "program.started", { subject: "week-2" });
  const stalled = transition({ rules }, started.state, "gateStalled", {
    gap: "latency-spike",
    triesPath: "/workspace/org/tries",
  });
  const proposed = transition({ rules }, stalled.state, "topologyProposed", {
    childProposal: '{"name":"drill"}',
    childBatch: "",
    loopProposal: "",
    loopId: "",
    candidateLabel: "ckpt-branch-v1",
  });
  expect(proposed.intent).toMatchObject({ kind: "attach", port: "evolveBranch" });

  const branchDone = transition({ rules }, proposed.state, "branchDone", {
    child: "child:era-1",
    checkpointPath: "/workspace/org/ckpt/era-1.pt",
    valLoss: RETURNED_VAL_LOSS,
  });
  expect(branchDone.state).toMatchObject({
    lastChild: "child:era-1",
    checkpointPath: "/workspace/org/ckpt/era-1.pt",
    valLoss: RETURNED_VAL_LOSS,
    lossGain: EXPECTED_LOSS_GAIN,
    note: null,
  });
  expect(branchDone.intent).toEqual({
    kind: "request",
    action: "metricExaminer.certify",
    reads: {
      era: "era",
      child: "lastChild",
      checkpointPath: "checkpointPath",
      valLoss: "valLoss",
      lossGain: "lossGain",
      note: "note",
    },
  });

  const certified = transition({ rules }, branchDone.state, "certified", { isPromoted: true });
  expect(certified.state.checkpointPath).toBe("/workspace/org/ckpt/era-1.pt");
  expect(certified.intent).toEqual({
    kind: "request",
    action: "checkpointGate.check",
    reads: {
      era: "era",
      playbookJson: "playbookJson",
      checkpointPath: "checkpointPath",
    },
  });
});

test("organism fails at compile time when any role action declares an unmapped required input field", () => {
  expect(() => authorGymProgram(UNMAPPED_EXAMINER_INPUT_SCRIPT)).toThrow(
    'Organism role "badExaminer.certify" declares unmapped required input field "unmappedMetric"',
  );
  expect(() => authorGymProgram(UNMAPPED_GATE_INPUT_SCRIPT)).toThrow(
    'Organism role "badGate.check" declares unmapped required input field "unmappedFlag"',
  );
  expect(() => authorGymProgram(UNMAPPED_ARCHITECT_INPUT_SCRIPT)).toThrow(
    'Organism role "badArchitect.synthesize" declares unmapped required input field "unmappedHint"',
  );
});
