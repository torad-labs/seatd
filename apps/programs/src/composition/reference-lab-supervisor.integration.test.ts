import { expect, test } from "bun:test";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { compile } from "../control/author.adapter.ts";
import { replayProgram } from "../run/_replay-program.ts";
import { claim } from "../run/finalizer-claim.policy.ts";
import type { Cut, Input } from "../run/reactions.types.ts";
import {
  admitRun,
  capArgv,
  capDeniedPaths,
  dispatchAndAnswer,
  examplePath,
  parseJsonRecord,
  requestPayload,
  step,
} from "./_reference-test-harness.ts";

const SEALED_EXAM = "/datasets/confirm-held-out";
const POLICY_LIMIT = 8;
const SCORE_PROMOTED = 0.8;
const SCORE_CLEAN = 0.9;
const SCORE_GRAD = 0.99;

const STALLED_FIELDS = {
  gap: "modal-dialog",
  triesPath: "/tmp/tries.jsonl",
  logsPath: "/tmp/logs",
  seeds: ["s1", "s2"],
};

function loopSettledInput(options: {
  readonly childRunId: string;
  readonly disposition: string;
  readonly valuesJson: string;
}): Extract<Input, { kind: "keyed" }> {
  return {
    kind: "keyed",
    eventId: `loop:${options.childRunId}`,
    scope: "loops",
    key: options.childRunId,
    event: "loopSettled",
    payload: {
      childRunId: options.childRunId,
      disposition: options.disposition,
      batchStatus: "single",
      success: 1,
      loss: 0,
      valuesJson: options.valuesJson,
      wakeKey: options.childRunId,
    },
  };
}

function driveLabToBetweenEras(journal: ReactionStore, run: string): Cut {
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, { outcome: "GateStalled", fields: STALLED_FIELDS });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, {
    outcome: "ReviewSkipped",
    fields: { status: "skipped", reason: "offline", detail: "test" },
  });
  const menu = step(journal, run, { input: { kind: "reduce" } }).choice;
  if (menu === undefined) {
    throw new Error("Expected expansionStrategy choice menu");
  }
  step(journal, run, {
    input: {
      kind: "select",
      actor: "coordinator",
      selection: {
        run: menu.run,
        decision: menu.decision,
        revision: menu.revision,
        checkpoint: menu.checkpoint,
        option: "synthesizeOpenChild",
      },
    },
  });
  dispatchAndAnswer(journal, run, {
    outcome: "TopologyProposed",
    fields: {
      tsProgramPath: "/workspace/rsi-lab/evolved.ts",
      loopPlanJson: "{}",
      loopId: "loop-1",
      candidateCheckRef: "check-era-1",
    },
  });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, {
    outcome: "loopSpawned",
    fields: { childRunId: "loop-1", wakeKey: "loop-1" },
  });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, { outcome: "openReturned", fields: { child: "open-child-1" } });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, {
    outcome: "CheckpointReady",
    fields: { candidateCheckpoint: "ckpt-1", parentCheckpoint: "ckpt-seed" },
  });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, {
    outcome: "ExamPromoted",
    fields: { checkpoint: "ckpt-1", playbookRef: "playbook-v1", score: SCORE_PROMOTED },
  });
  return step(journal, run, { input: { kind: "reduce" } });
}

function extractKeeperPlan(supervisorPlan: ProgramPlan): ProgramPlan {
  using store = new WorkflowStore(":memory:");
  const journal = admitRun(store, supervisorPlan, { run: "extract-keeper" });
  const cut = step(journal, "extract-keeper", { input: { kind: "reduce" } });
  const envelope = parseJsonRecord(String(requestPayload(cut.request).proposal ?? "{}"));
  const { templateJson } = envelope;
  if (typeof templateJson !== "string") {
    throw new Error("Expected templateJson in instantiate envelope");
  }
  return compileProgram(JSON.parse(templateJson));
}

test("multi-stage-rsi-lab enforces exam confinement and splits drill seeds from gap", async () => {
  const plan = await compile(examplePath("multi-stage-rsi-lab.ts"));
  expect(capDeniedPaths(plan, "fastGate")).toContain(SEALED_EXAM);
  expect(capDeniedPaths(plan, "architect")).toContain(SEALED_EXAM);
  expect(capArgv(plan, "reviewer")).toContain(SEALED_EXAM);
  for (const portId of ["drillBranch", "openBranch", "loops"]) {
    expect(plan.objective.extension?.ports.find((entry) => entry.id === portId)?.deniedPaths).toContain(
      SEALED_EXAM,
    );
  }
  using store = new WorkflowStore(":memory:");
  const run = "rsi-lab-drill";
  const journal = admitRun(store, plan, { run });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, { outcome: "GateStalled", fields: STALLED_FIELDS });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, {
    outcome: "ReviewSkipped",
    fields: { status: "skipped", reason: "offline", detail: "test" },
  });
  const drillCut = step(journal, run, { input: { kind: "reduce" } });
  const payload = requestPayload(drillCut.request);
  expect(drillCut.request?.action).toBe("drillBranch");
  expect(parseJsonRecord(String(payload.batch ?? "{}"))).toMatchObject({
    entries: ["s1", "s2"],
    capacity: 2,
  });
  expect(parseJsonRecord(String(payload.proposal ?? "{}"))).toMatchObject({
    initial: { gap: "modal-dialog" },
  });
  dispatchAndAnswer(journal, run, { outcome: "drillRefused", fields: { reason: "test-stop" } });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, { outcome: "UpdateRejected", fields: { reason: "end" } });
  const closed = step(journal, run, { input: { kind: "reduce" } });
  expect(await replayProgram(journal.history(run))).toEqual(closed);
});

async function steeredLabPlan(basePlan: ProgramPlan): Promise<ProgramPlan> {
  return await compile(examplePath("multi-stage-rsi-lab.ts"), {
    ...basePlan.objective,
    mode: "attended",
    policy: {
      rule: "choose-expansion-strategy",
      role: "coordinator",
      checkpoint: "policy-v1",
      visible: ["era", "stalledGap"],
      limit: POLICY_LIMIT,
      mode: "human",
    },
  });
}

interface EraTwoMismatchResult {
  readonly era2Payload: Readonly<Record<string, unknown>>;
  readonly end: Cut;
}

function finishEraTwoMismatch(journal: ReactionStore, run: string, deadline: number): EraTwoMismatchResult {
  const era2 = step(journal, run, { input: { kind: "expire" }, at: deadline });
  dispatchAndAnswer(journal, run, {
    outcome: "GateClean",
    fields: { triesPath: "/tmp/t2", score: SCORE_CLEAN },
  });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, {
    outcome: "CheckpointReady",
    fields: { candidateCheckpoint: "ckpt-2", parentCheckpoint: "ckpt-1" },
  });
  step(journal, run, { input: { kind: "reduce" } });
  dispatchAndAnswer(journal, run, {
    outcome: "ExamGraduated",
    fields: { checkpoint: "ckpt-wrong", score: SCORE_GRAD },
  });
  return {
    era2Payload: requestPayload(era2.request),
    end: step(journal, run, { input: { kind: "reduce" } }),
  };
}

test("multi-stage-rsi-lab ignores stale LoopSettled and catches checkpoint mismatch", async () => {
  const basePlan = await compile(examplePath("multi-stage-rsi-lab.ts"));
  using store = new WorkflowStore(":memory:");
  const run = "rsi-lab-loop";
  const journal = admitRun(store, await steeredLabPlan(basePlan), { run });
  const betweenEras = driveLabToBetweenEras(journal, run);
  expect(betweenEras.values).toMatchObject({ era: 2, labPhase: "betweenEras", activeLoopId: "loop-1" });

  const afterStale = step(journal, run, {
    input: loopSettledInput({ childRunId: "loop-0", disposition: "failure", valuesJson: "{}" }),
  });
  expect(afterStale.values).toMatchObject({ activeLoopId: "loop-1", lastLoopDisposition: "", era: 2 });
  const afterMatch = step(journal, run, {
    input: loopSettledInput({ childRunId: "loop-1", disposition: "success", valuesJson: '{"gain":2}' }),
  });
  expect(afterMatch.values).toMatchObject({ activeLoopId: "", lastLoopDisposition: "success", era: 2 });

  const deadline = afterMatch.timer?.deadline;
  if (deadline === undefined) {
    throw new Error("Expected inter-era timer deadline");
  }
  const { era2Payload, end } = finishEraTwoMismatch(journal, run, deadline);
  expect(era2Payload).toMatchObject({ era: 2, checkpoint: "ckpt-1" });
  expect(end.disposition).toBe("failure");
  expect(end.monitors?.["sealed-rsi-constitution"]?.state).toBe("violated");
  expect(await replayProgram(journal.history(run))).toEqual(end);
});

test("self-healing-supervisor keeper reaches retirement and clears activeLease on commit", async () => {
  const supervisorPlan = await compile(examplePath("self-healing-supervisor.ts"));
  const keeperPlan = extractKeeperPlan(supervisorPlan);

  using keeperStore = new WorkflowStore(":memory:");
  const retiredJournal = admitRun(keeperStore, keeperPlan, { run: "keeper-retire" });
  step(retiredJournal, "keeper-retire", { input: { kind: "reduce" } });
  dispatchAndAnswer(retiredJournal, "keeper-retire", { outcome: "QueueRetired", fields: { reason: "done" } });
  const retiredCut = step(retiredJournal, "keeper-retire", { input: { kind: "reduce" } });
  expect(retiredCut.disposition).toBe("success");
  expect(retiredCut.returned).toEqual({ cycleStatus: "retired" });
  expect(await replayProgram(retiredJournal.history("keeper-retire"))).toEqual(retiredCut);

  using commitStore = new WorkflowStore(":memory:");
  const commitJournal = admitRun(commitStore, keeperPlan, { run: "keeper-commit" });
  step(commitJournal, "keeper-commit", { input: { kind: "reduce" } });
  dispatchAndAnswer(commitJournal, "keeper-commit", {
    outcome: "LeaseClaimed",
    fields: { leaseId: "lease-7", taskId: "task-7", payloadJson: "{}" },
  });
  step(commitJournal, "keeper-commit", { input: { kind: "reduce" } });
  dispatchAndAnswer(commitJournal, "keeper-commit", {
    outcome: "ExperimentDone",
    fields: { summary: "ok", passed: true },
  });
  step(commitJournal, "keeper-commit", { input: { kind: "reduce" } });
  dispatchAndAnswer(commitJournal, "keeper-commit", {
    outcome: "OutcomeCommitted",
    fields: { taskId: "task-7", verifiedCount: 1 },
  });
  const committedCut = step(commitJournal, "keeper-commit", { input: { kind: "reduce" } });
  const releaseFinalizer = committedCut.finalizers?.[0];
  if (releaseFinalizer === undefined) {
    throw new Error("Expected releaseLease finalizer");
  }
  const releaseReq = claim(commitJournal.admission("keeper-commit"), releaseFinalizer, {
    binding: commitJournal.admission("keeper-commit").binding,
    values: committedCut.values,
  });
  expect(requestPayload(releaseReq)).toEqual({ leaseId: "" });
});

test("self-healing-supervisor respawns idle cycles on cadence delay and stops on retired", async () => {
  const supervisorPlan = await compile(examplePath("self-healing-supervisor.ts"));
  using supStore = new WorkflowStore(":memory:");
  const supJournal = admitRun(supStore, supervisorPlan, { run: "sup-retire" });
  step(supJournal, "sup-retire", { input: { kind: "reduce" } });
  dispatchAndAnswer(supJournal, "sup-retire", {
    outcome: "keeperReturned",
    fields: { child: "c1", cycleStatus: "idle" },
  });
  const waitingCycle = step(supJournal, "sup-retire", { input: { kind: "reduce" } });
  const cadenceDeadline = waitingCycle.timer?.deadline;
  if (cadenceDeadline === undefined) {
    throw new Error("Expected cadence timer deadline");
  }
  step(supJournal, "sup-retire", { input: { kind: "expire" }, at: cadenceDeadline });
  dispatchAndAnswer(supJournal, "sup-retire", {
    outcome: "keeperReturned",
    fields: { child: "c2", cycleStatus: "retired" },
  });
  const supDone = step(supJournal, "sup-retire", { input: { kind: "reduce" } });
  expect(supDone.disposition).toBe("success");
  expect(supDone.returned).toEqual({ totalCycles: 2 });
  expect(await replayProgram(supJournal.history("sup-retire"))).toEqual(supDone);
});
