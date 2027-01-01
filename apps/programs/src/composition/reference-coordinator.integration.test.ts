import { expect, test } from "bun:test";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { compile } from "../control/author.adapter.ts";
import { replayProgram } from "../run/_replay-program.ts";
import { claim } from "../run/finalizer-claim.policy.ts";
import type { Cut } from "../run/reactions.types.ts";
import {
  admitRun,
  dispatchAndAnswer,
  driveCoordinatorToSubmitted,
  examplePath,
  keyedJobInput,
  pendingAwakeables,
  requestPayload,
  step,
} from "./_reference-test-harness.ts";

const SEQ_A_RESULTS = 3;
const SEQ_A_DUP = 4;
const EARLY_EVENTS = [
  keyedJobInput({ seq: 1, event: "JobEnded", workId: "work-A", resultsState: "pending", resultsDigest: "" }),
  keyedJobInput({
    seq: 2,
    event: "JobEnded",
    workId: "work-B",
    resultsState: "complete",
    resultsDigest: "sha-B",
  }),
];
const LATE_A_RESULTS = keyedJobInput({
  seq: SEQ_A_RESULTS,
  event: "JobResults",
  workId: "work-A",
  resultsDigest: "sha-A",
});
const DUP_A_ENDED = keyedJobInput({
  seq: SEQ_A_DUP,
  event: "JobEnded",
  workId: "work-A",
  resultsState: "complete",
  resultsDigest: "sha-A-tampered",
});

interface ApprovedPromotionResult {
  readonly promotePayload: Readonly<Record<string, unknown>>;
  readonly closed: Cut;
  readonly drainPayload: Readonly<Record<string, unknown>>;
}

function approveAndPromote(journal: ReactionStore, run: string, token: string): ApprovedPromotionResult {
  const approved = { workId: "work-A", resultsDigest: "sha-A", approver: "ops", isApproved: true };
  const promoting = step(journal, run, { input: { kind: "awake", token, payload: approved } });
  dispatchAndAnswer(journal, run, { outcome: "CandidatePromoted", fields: { releaseId: "rel-1" } });
  const closed = step(journal, run, { input: { kind: "reduce" } });
  const finalizer = closed.finalizers?.[0];
  if (finalizer === undefined) {
    throw new Error("Expected returnGrant finalizer");
  }
  const drainReq = claim(journal.admission(run), finalizer, {
    binding: journal.admission(run).binding,
    values: closed.values,
  });
  return {
    promotePayload: requestPayload(promoting.request),
    closed,
    drainPayload: requestPayload(drainReq),
  };
}

test("capacity-job-coordinator returns grant early, ignores A pending and B complete, and replays", async () => {
  const plan = await compile(examplePath("capacity-job-coordinator.ts"));
  using store = new WorkflowStore(":memory:");
  const run = "coord-happy";
  const journal = admitRun(store, plan, {
    run,
    inputFields: { project: "p06", requestedWorkers: 2, targets: ["target-a", "target-b"] },
  });
  const prep = driveCoordinatorToSubmitted(journal, run, { earlyEvents: EARLY_EVENTS });
  expect(prep).toMatchObject({
    askAction: "capacity-governor.ask",
    waveAction: "trialWave",
    waveBatch: { entries: ["target-a", "target-b"], capacity: 2 },
    returnAction: "capacity-governor.returnGrant",
    returnPayload: { grantId: "grant-1" },
    submitAction: "job-bridge.submitSummary",
    submitGrantId: "",
  });
  expect(pendingAwakeables(step(journal, run, { input: { kind: "reduce" } }))).toHaveLength(0);
  expect(step(journal, run, { input: { kind: "reduce" } }).values?.resultsDigest).toBe("");
  const afterB = step(journal, run, { input: { kind: "reduce" } });
  expect(afterB.values).toMatchObject({ activeWorkId: "work-A", coordPhase: "waitingResults" });
  expect(pendingAwakeables(afterB)).toHaveLength(0);

  const token = pendingAwakeables(step(journal, run, { input: LATE_A_RESULTS }))[0]?.token;
  if (token === undefined) {
    throw new Error("Expected PromoteApproved awakeable token");
  }
  const afterDup = step(journal, run, { input: DUP_A_ENDED });
  expect(afterDup.values?.resultsDigest).toBe("sha-A");
  expect(pendingAwakeables(afterDup).map((entry) => entry.token)).toEqual([token]);

  const settled = approveAndPromote(journal, run, token);
  expect(settled.promotePayload).toEqual({ workId: "work-A", resultsDigest: "sha-A", approver: "ops" });
  expect(settled.closed.disposition).toBe("success");
  expect(settled.closed.monitors?.["sealed-promotion-audit"]?.state).toBe("promoted");
  expect(settled.drainPayload).toEqual({ grantId: "" });
  expect(await replayProgram(journal.history(run))).toEqual(settled.closed);
});

test("capacity-job-coordinator rejects mismatched digest on PromoteApproved without promoting", async () => {
  const plan = await compile(examplePath("capacity-job-coordinator.ts"));
  using store = new WorkflowStore(":memory:");
  const run = "coord-mismatch";
  const journal = admitRun(store, plan, {
    run,
    inputFields: { project: "p06", requestedWorkers: 1, targets: ["target-a"] },
  });
  driveCoordinatorToSubmitted(journal, run, {});
  step(journal, run, { input: { kind: "reduce" } });
  const awaiting = step(journal, run, {
    input: keyedJobInput({ seq: 1, event: "JobResults", workId: "work-A", resultsDigest: "sha-A" }),
  });
  const token = pendingAwakeables(awaiting)[0]?.token;
  if (token === undefined) {
    throw new Error("Expected approval token");
  }
  const badPayload = { workId: "work-A", resultsDigest: "sha-B", approver: "ops", isApproved: true };
  const rejected = step(journal, run, { input: { kind: "awake", token, payload: badPayload } });
  expect(rejected.disposition).toBe("failure");
  expect(rejected.monitors?.["sealed-promotion-audit"]?.state).toBe("violated");
  const promoted = journal
    .history(run)
    .entries.some((entry) => entry.cut.request?.action === "job-bridge.promoteCandidate");
  expect(promoted).toBe(false);
  expect(await replayProgram(journal.history(run))).toEqual(rejected);
});
