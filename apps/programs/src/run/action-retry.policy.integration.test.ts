import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  BACKOFF_MS,
  buildClusterCappedRetryPlan,
  buildConditionalRetryPlan,
  buildReplyRetryPlan,
  buildShortDeadlineRetryPlan,
  RUN_TIMEOUT_MS,
  SHORT_BACKOFF_MS,
  SHORT_RUN_TIMEOUT_MS,
} from "./_action-retry-plans.ts";
import { replayProgram } from "./_replay-program.ts";
import { launch } from "./program.service.ts";
import { progress } from "./reactions.service.ts";
import type { Cut, Input, Receipt } from "./reactions.types.ts";

const STARTED_AT = 1000;
const RECEIPT_STEP_MS = 5;
const AWAKE_STEP_MS = 15;

function step(
  store: WorkflowStore,
  runId: string,
  options: { readonly input: Input; readonly at: number },
): Cut {
  const journal = new ReactionStore(store);
  const { revision } = journal.read(runId);
  const next = journal.commit(runId, revision, options);
  if (next === undefined) {
    throw new Error("Lost journal ownership");
  }
  return next;
}

test("action retry rebinds a pending reply return-port submission and replays with zero dispatches", async () => {
  using root = replayDirectory();
  using db = new WorkflowStore(`${root.path}/reply-retry.sqlite`);
  const runId = "reply-retry-run";
  const admission = launch({ plan: buildReplyRetryPlan(), run: runId, input: "job-1" }, "host");
  const journal = new ReactionStore(db);
  journal.admit(admission, STARTED_AT);

  const firstCommitted = step(db, runId, { input: { kind: "reduce" }, at: STARTED_AT });
  const [token] = Object.keys(firstCommitted.awakeables ?? {});
  if (token === undefined || firstCommitted.request === undefined) {
    throw new Error("Expected armed awakeable token and initial request");
  }
  step(db, runId, { input: { kind: "dispatch", binding: admission.binding }, at: STARTED_AT });

  const busyAt = STARTED_AT + SHORT_BACKOFF_MS;
  const busyReceipt: Receipt = {
    request: firstCommitted.request,
    application: "app-attempt-0",
    outcome: "busy",
    fields: { reason: "warming" },
  };
  const retriedCut = step(db, runId, { input: { kind: "receipt", receipt: busyReceipt }, at: busyAt });
  expect(retriedCut.phase).toBe("committed");
  expect(retriedCut.retry?.attempt).toBe(1);
  expect(retriedCut.awakeables?.[token]?.submission?.operation).toBe(retriedCut.request?.operation);

  const retryAt = retriedCut.retry?.notBefore ?? busyAt + BACKOFF_MS;
  const sentRetry = step(db, runId, { input: { kind: "dispatch", binding: admission.binding }, at: retryAt });
  if (sentRetry.request === undefined) {
    throw new Error("Expected retried request");
  }
  const acceptedReceipt: Receipt = {
    request: sentRetry.request,
    application: "app-attempt-1",
    outcome: "accepted",
    fields: {},
  };
  const waitingCut = step(db, runId, {
    input: { kind: "receipt", receipt: acceptedReceipt },
    at: retryAt + RECEIPT_STEP_MS,
  });
  expect(waitingCut.phase).toBe("waiting");

  const settled = step(db, runId, {
    input: { kind: "awake", token, payload: { isOk: true } },
    at: retryAt + AWAKE_STEP_MS,
  });
  expect(settled.phase).toBe("closed");
  expect(settled.disposition).toBe("success");
  expect(await replayProgram(journal.history(runId))).toEqual(settled);
});

test("action retry stops at the owning cluster maxActions ceiling and delivers the failure receipt", async () => {
  using root = replayDirectory();
  using db = new WorkflowStore(`${root.path}/cluster-retry.sqlite`);
  const runId = "cluster-retry-run";
  const admission = launch(
    { plan: buildClusterCappedRetryPlan(RUN_TIMEOUT_MS), run: runId, input: "s1" },
    "host",
  );
  const journal = new ReactionStore(db);
  journal.admit(admission, STARTED_AT);

  const committed = step(db, runId, { input: { kind: "reduce" }, at: STARTED_AT });
  if (committed.request === undefined) {
    throw new Error("Expected initial cluster request");
  }
  step(db, runId, { input: { kind: "dispatch", binding: admission.binding }, at: STARTED_AT });
  const transientReceipt: Receipt = {
    request: committed.request,
    application: "app-0",
    outcome: "transient",
    fields: {},
  };
  const receiptAt = STARTED_AT + RECEIPT_STEP_MS;
  const answered = step(db, runId, { input: { kind: "receipt", receipt: transientReceipt }, at: receiptAt });
  expect(answered.phase).toBe("answered");
  expect(answered.retry).toBeUndefined();

  const closed = step(db, runId, { input: { kind: "reduce" }, at: receiptAt });
  expect(closed.disposition).toBe("failure");
  expect(await replayProgram(journal.history(runId))).toEqual(closed);
});

test("retry backoff past the run deadline sleeps only until cut.deadline and commits expire", async () => {
  using root = replayDirectory();
  using db = new WorkflowStore(`${root.path}/deadline-retry.sqlite`);
  const runId = "deadline-retry-run";
  const admission = launch({ plan: buildShortDeadlineRetryPlan(), run: runId, input: "s1" }, "host");
  const journal = new ReactionStore(db);
  journal.admit(admission, STARTED_AT);

  const committed = step(db, runId, { input: { kind: "reduce" }, at: STARTED_AT });
  if (committed.request === undefined) {
    throw new Error("Expected initial request");
  }
  step(db, runId, { input: { kind: "dispatch", binding: admission.binding }, at: STARTED_AT });
  const receiptAt = STARTED_AT + RECEIPT_STEP_MS;
  const retried = step(db, runId, {
    input: {
      kind: "receipt",
      receipt: { request: committed.request, application: "a0", outcome: "transient", fields: {} },
    },
    at: receiptAt,
  });
  const expectedNotBefore = receiptAt + SHORT_BACKOFF_MS;
  expect(retried.retry?.notBefore).toBe(expectedNotBefore);

  let clock = receiptAt;
  const targets: number[] = [];
  const checker = {
    current: () => admission.binding,
    send: (): Promise<undefined> => Promise.resolve(undefined),
    lookup: (): Promise<undefined> => Promise.resolve(undefined),
  };
  await progress(journal, runId, {
    checker,
    now: () => clock,
    waitUntil: (targetMs: number): Promise<void> => {
      targets.push(targetMs);
      clock = STARTED_AT + SHORT_RUN_TIMEOUT_MS;
      return Promise.resolve();
    },
  });
  expect(targets).toEqual([expectedNotBefore]);
  const expired = step(db, runId, { input: { kind: "reduce" }, at: clock });
  expect(expired.disposition).toBe("expired");
  expect(await replayProgram(journal.history(runId))).toEqual(expired);
});

test("conditional retry.when retries only matching outcome fields and delivers non-matching failures directly", async () => {
  using root = replayDirectory();
  using db = new WorkflowStore(`${root.path}/conditional-retry.sqlite`);
  const runId = "conditional-retry-run";
  const admission = launch({ plan: buildConditionalRetryPlan(), run: runId, input: "s1" }, "host");
  const journal = new ReactionStore(db);
  journal.admit(admission, STARTED_AT);

  const first = step(db, runId, { input: { kind: "reduce" }, at: STARTED_AT });
  if (first.request === undefined) {
    throw new Error("Expected initial request");
  }
  step(db, runId, { input: { kind: "dispatch", binding: admission.binding }, at: STARTED_AT });

  const retryAt = STARTED_AT + RECEIPT_STEP_MS;
  const retried = step(db, runId, {
    input: {
      kind: "receipt",
      receipt: {
        request: first.request,
        application: "attempt-0",
        outcome: "failed",
        fields: { disposition: "retry" },
      },
    },
    at: retryAt,
  });
  expect(retried.phase).toBe("committed");
  expect(retried.retry?.attempt).toBe(1);

  const secondSendAt = retried.retry?.notBefore ?? retryAt + BACKOFF_MS;
  const secondSent = step(db, runId, {
    input: { kind: "dispatch", binding: admission.binding },
    at: secondSendAt,
  });
  if (secondSent.request === undefined) {
    throw new Error("Expected retried request");
  }

  const fatalAt = secondSendAt + RECEIPT_STEP_MS;
  const answered = step(db, runId, {
    input: {
      kind: "receipt",
      receipt: {
        request: secondSent.request,
        application: "attempt-1",
        outcome: "failed",
        fields: { disposition: "fatal" },
      },
    },
    at: fatalAt,
  });
  expect(answered.phase).toBe("answered");
  expect(answered.retry).toBeUndefined();

  const settled = step(db, runId, { input: { kind: "reduce" }, at: fatalAt });
  expect(settled.phase).toBe("closed");
  expect(settled.disposition).toBe("failure");
  expect(await replayProgram(journal.history(runId))).toEqual(settled);
});
