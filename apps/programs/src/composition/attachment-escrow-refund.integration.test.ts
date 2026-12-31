import { expect, test } from "bun:test";
import type { ProgramPlan } from "@seatd/program/reactions";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import type { Link } from "../adapters/sqlite/links.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { launch } from "../run/program.service.ts";
import { replay } from "../run/reactions.policy.ts";
import {
  buildChildPlan,
  buildSequentialParentPlan,
  CHILD_WORST_CASE_LIMIT,
  createHarness,
  executeChildRun,
  type Harness,
  LIGHT_CHILD_ACTIONS,
  SEQUENTIAL_WAVES,
  TIGHT_MAX_PROPOSALS,
} from "./_attachment-escrow-refund.ts";
import { claimChild, returnChild } from "./attachment-continuation.ts";

const THREE_WAVES = 3;

function startParent(harness: Harness, parentPlan: ProgramPlan, parentRun: string): number {
  const at = Date.now();
  const admission = launch({ plan: parentPlan, run: parentRun, input: parentRun }, `${parentRun}-key`);
  harness.rows.save({
    run: parentRun,
    plan: parentPlan,
    key: `${parentRun}-key`,
    started: at,
    subject: parentRun,
    live: {
      binding: admission.binding,
      source: "host",
      child: 1,
      attempt: 1,
      episode: "ep-1",
      seat: parentRun,
    },
  });
  harness.journal.admit(admission, at);
  return at;
}

function advanceAndClaimWave(harness: Harness, parentRun: string, at: number): Link | undefined {
  harness.journal.commit(parentRun, harness.journal.read(parentRun).revision, {
    at,
    input: { kind: "reduce" },
  });
  const req = harness.journal.read(parentRun).cut.request;
  if (!req?.attachment) {
    throw new Error("Expected parent attachment request");
  }
  return claimChild(harness, req);
}

test("a parent with limit 64 runs sequential attach() children reserving 32 actions each and refunds unused maxActions on clean settlement", () => {
  const childPlan = verifiedPlan(buildChildPlan());
  const parentPlan = verifiedPlan(buildSequentialParentPlan(childPlan, { targetWaves: SEQUENTIAL_WAVES }));
  using store = new WorkflowStore(":memory:");
  const harness = createHarness(store);
  const parentRun = "parent-refund";
  const at = startParent(harness, parentPlan, parentRun);

  for (let wave = 1; wave <= SEQUENTIAL_WAVES; wave += 1) {
    const link = advanceAndClaimWave(harness, parentRun, at);
    if (!link) {
      throw new Error(`Wave ${wave} attachment was unexpectedly refused`);
    }
    expect(link.escrow.actions).toBe(CHILD_WORST_CASE_LIMIT);
    executeChildRun(harness, link, { actionsToConsume: LIGHT_CHILD_ACTIONS, isCleanSettlement: true });
    expect(returnChild(harness, link, { status: "success", reference: "late" })).toBe(false);
    expect(harness.links.parent(link.child)?.escrow.actions).toBe(LIGHT_CHILD_ACTIONS);
  }

  harness.journal.commit(parentRun, harness.journal.read(parentRun).revision, {
    at,
    input: { kind: "reduce" },
  });
  harness.journal.commit(parentRun, harness.journal.read(parentRun).revision, {
    at,
    input: { kind: "settleCleanup", result: "proven", isResultKept: true },
  });
  expect(harness.links.list(parentRun).map((entry) => entry.escrow.actions)).toEqual([
    LIGHT_CHILD_ACTIONS,
    LIGHT_CHILD_ACTIONS,
    LIGHT_CHILD_ACTIONS,
    LIGHT_CHILD_ACTIONS,
    LIGHT_CHILD_ACTIONS,
  ]);
  expect(harness.links.attemptCount(parentRun)).toBe(SEQUENTIAL_WAVES);
  expect(replay(harness.journal.history(parentRun))).toMatchObject({
    phase: "closed",
    disposition: "success",
    cleanup: "proven",
  });
});

test("children consuming the full 32-action budget enforce the 64-action parent ceiling", () => {
  const childPlan = verifiedPlan(buildChildPlan());
  const parentPlan = verifiedPlan(buildSequentialParentPlan(childPlan, { targetWaves: THREE_WAVES }));
  using store = new WorkflowStore(":memory:");
  const harness = createHarness(store);
  const parentRun = "parent-full-ceiling";
  const at = startParent(harness, parentPlan, parentRun);

  for (let wave = 1; wave <= 2; wave += 1) {
    const link = advanceAndClaimWave(harness, parentRun, at);
    if (!link) {
      throw new Error(`Wave ${wave} should fit within 64 actions`);
    }
    executeChildRun(harness, link, { actionsToConsume: CHILD_WORST_CASE_LIMIT, isCleanSettlement: true });
    expect(harness.links.parent(link.child)?.escrow.actions).toBe(CHILD_WORST_CASE_LIMIT);
  }

  expect(advanceAndClaimWave(harness, parentRun, at)).toBeUndefined();
  expect(harness.journal.read(parentRun).cut.receipt).toMatchObject({
    outcome: "childRefused",
    fields: { reason: "Insufficient child or action budget" },
  });
});

test("unclean children receive no maxActions refund and maxProposals stays non-refundable", () => {
  const childPlan = verifiedPlan(buildChildPlan());
  const uncleanParentPlan = verifiedPlan(buildSequentialParentPlan(childPlan, { targetWaves: THREE_WAVES }));
  using uncleanStore = new WorkflowStore(":memory:");
  const uncleanHarness = createHarness(uncleanStore);
  const uncleanAt = startParent(uncleanHarness, uncleanParentPlan, "parent-unclean");
  const uncleanLink = advanceAndClaimWave(uncleanHarness, "parent-unclean", uncleanAt);
  if (!uncleanLink) {
    throw new Error("Expected first child link");
  }
  executeChildRun(uncleanHarness, uncleanLink, {
    actionsToConsume: LIGHT_CHILD_ACTIONS,
    isCleanSettlement: false,
  });
  expect(uncleanHarness.links.parent(uncleanLink.child)?.escrow.actions).toBe(CHILD_WORST_CASE_LIMIT);

  const tightParentPlan = verifiedPlan(
    buildSequentialParentPlan(childPlan, { targetWaves: THREE_WAVES, maxProposals: TIGHT_MAX_PROPOSALS }),
  );
  using tightStore = new WorkflowStore(":memory:");
  const tightHarness = createHarness(tightStore);
  const tightAt = startParent(tightHarness, tightParentPlan, "parent-proposals");
  for (let wave = 1; wave <= TIGHT_MAX_PROPOSALS; wave += 1) {
    const link = advanceAndClaimWave(tightHarness, "parent-proposals", tightAt);
    if (!link) {
      throw new Error("Expected child link within maxProposals");
    }
    executeChildRun(tightHarness, link, { actionsToConsume: LIGHT_CHILD_ACTIONS, isCleanSettlement: true });
    expect(tightHarness.links.parent(link.child)?.escrow.actions).toBe(LIGHT_CHILD_ACTIONS);
  }
  expect(advanceAndClaimWave(tightHarness, "parent-proposals", tightAt)).toBeUndefined();
  expect(tightHarness.journal.read("parent-proposals").cut.receipt).toMatchObject({
    outcome: "childRefused",
    fields: { reason: "Attachment proposal budget exhausted" },
  });
});
