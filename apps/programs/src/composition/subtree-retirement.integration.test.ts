import { expect, test } from "bun:test";
import { connectPrograms } from "@seatd/client/program-client";
import { verifyBatch } from "@seatd/program/reactions";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { HOST_TOKEN, standIn } from "../run/_daemon-stand-in.ts";
import { programAddress } from "../run/daemon-address.adapter.ts";
import {
  admitAndDispatchInitial,
  advanceParentToSentAttachment,
  buildChildAndParentPlans,
  STEPS_RUN,
} from "./_batch-attachment-fixtures.ts";
import { run } from "./_inspection.ts";
import { closedWorker, settlementContext } from "./_settled-worker.ts";
import { retireParentAndDescendants, seedNestedSubtree } from "./_subtree-retirement-fixtures.ts";
import { Attachments } from "./attachments.ts";
import { evaluateSettledBatch } from "./batch-evaluation.ts";
import { BatchRunner } from "./batch-runner.ts";
import { causalInspection, outcome, showEndpoint } from "./causal-inspection.ts";
import { programHost } from "./program-host.ts";
import { runCoordinator } from "./run-coordinator.ts";
import { settleRun } from "./run-settlement.ts";
import { subtreeRetirement } from "./subtree-retirement.ts";

const EXPIRED_OFFSET_MS = 1000;

test("causalInspection, showEndpoint, and outcome report isSubtreeRetired across settlement and cleanup faults", async () => {
  {
    using dir = replayDirectory();
    using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
    using cleanStore = new WorkflowStore(":memory:");
    const cleanCtx = settlementContext(cleanStore, dir.path);
    const cleanRow = closedWorker(cleanCtx);
    expect(causalInspection(cleanStore, run)).toMatchObject({
      isSubtreeRetired: false,
      unretired: [{ id: run, kind: "run", reason: "unsettled" }],
    });
    await settleRun(cleanCtx, cleanRow, Date.now());
    const settled = cleanCtx.rows.read(run);
    if (settled === undefined) {
      throw new Error("Missing settled row");
    }
    expect(causalInspection(cleanStore, run)).toMatchObject({ isSubtreeRetired: true });
    expect(causalInspection(cleanStore, run)).not.toHaveProperty("unretired");
    expect(showEndpoint(cleanCtx, settled)).toMatchObject({ isSubtreeRetired: true });
    expect(outcome(cleanCtx, settled)).toMatchObject({ isSubtreeRetired: true });
  }
  {
    using dir = replayDirectory();
    using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
      release: () => ({ ok: false, error: "BACKEND_DENIED", reason: "still busy" }),
    });
    using faultStore = new WorkflowStore(":memory:");
    const faultCtx = settlementContext(faultStore, dir.path);
    await settleRun(faultCtx, closedWorker(faultCtx), Date.now());
    expect(causalInspection(faultStore, run)).toMatchObject({
      isSubtreeRetired: false,
      unretired: [{ id: run, kind: "run", reason: "not-retired" }],
    });
  }
});

test("subtreeRetirement tracks links, batch slots, quarantined slots, spawned loops, and cleanup faults", () => {
  using dir = replayDirectory();
  const plans = buildChildAndParentPlans(dir.path);
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const { linkChild, slot0Run, slot1Run } = seedNestedSubtree(store, plans);
  const activeReport = subtreeRetirement(store, "parent-tree");
  expect(activeReport.isSubtreeRetired).toBe(false);
  expect(activeReport.unretired).toEqual(
    expect.arrayContaining([
      { id: "parent-tree", kind: "run", reason: "unsettled" },
      { id: linkChild, kind: "link", reason: "link:running" },
      { id: slot0Run, kind: "batch-slot", reason: "slot:active" },
      { id: slot1Run, kind: "batch-slot", reason: "slot:active" },
      { id: "loop-child-1", kind: "loop", reason: "loop:running" },
    ]),
  );
  retireParentAndDescendants(store, plans.childPlan, { slot0Run, slot1Run });
  expect(subtreeRetirement(store, "parent-tree")).toEqual({
    isSubtreeRetired: false,
    unretired: [{ id: slot1Run, kind: "batch-slot", reason: "slot:quarantined" }],
  });
  store.db.run("UPDATE batch_items SET state='settled', disposition='failure' WHERE run=?", [slot1Run]);
  expect(subtreeRetirement(store, "parent-tree")).toEqual({ isSubtreeRetired: true, unretired: [] });
  const slot0Row = rows.read(slot0Run);
  if (slot0Row === undefined) {
    throw new Error("Missing slot0 row");
  }
  const fault = {
    reason: "tool stuck",
    at: Date.now(),
    held: [{ tool: "drill", seat: "s0", episode: "e0" }],
  };
  rows.save({ ...slot0Row, cleanupFault: fault });
  expect(subtreeRetirement(store, "parent-tree")).toEqual({
    isSubtreeRetired: false,
    unretired: [{ id: slot0Run, kind: "run", reason: "cleanup-fault" }],
  });
  rows.save({ ...slot0Row, cleanupFault: { ...fault, recoveredAt: Date.now() } });
  expect(subtreeRetirement(store, "parent-tree")).toEqual({ isSubtreeRetired: true, unretired: [] });
});

test("evaluateSettledBatch returns expired when unresolved slots hit link.deadline without quarantine", () => {
  using dir = replayDirectory();
  const { childPlan, parentPlan } = buildChildAndParentPlans(dir.path);
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const batches = new Batches(store);
  const manifest = verifyBatch(childPlan, {
    version: 1,
    slots: [{ id: "slot-0", subject: "s0" }],
    capacity: 1,
    maxActions: STEPS_RUN,
    completion: { minimumSuccesses: 1 },
  });
  advanceParentToSentAttachment(store, parentPlan, {
    run: "expired-batch-parent",
    proposal: JSON.stringify(childPlan),
    batch: JSON.stringify(manifest),
  });
  const req = journal.read("expired-batch-parent").cut.request;
  if (req === undefined) {
    throw new Error("Missing request");
  }
  const link = links.continueRun(req, rows.broker);
  if (link instanceof Error) {
    throw link;
  }
  batches.admit(link.child, childPlan, manifest);
  batches.claim();
  const expiredLink = { ...link, deadline: Date.now() - EXPIRED_OFFSET_MS };
  expect(evaluateSettledBatch(expiredLink, batches, { rows, journal })).toBe("expired");
});

test("a faulted parent closes its open extension_links child during settlement", async () => {
  using dir = replayDirectory();
  const { childPlan, parentPlan } = buildChildAndParentPlans(dir.path);
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const abortController = new AbortController();
  const managed = runCoordinator(store, dir.path, {
    signal: abortController.signal,
    changed: () => undefined,
    failed(error: unknown): never {
      throw error;
    },
  });
  const groups = new BatchRunner(store, managed, abortController.signal);
  const attachments = new Attachments(store, managed, {
    root: dir.path,
    signal: abortController.signal,
    groups,
  });
  groups.bindCancel((id: string) => attachments.cancelRun(id));
  advanceParentToSentAttachment(store, parentPlan, {
    run: "faulted-parent",
    proposal: JSON.stringify(childPlan),
    batch: "",
  });
  const req = journal.read("faulted-parent").cut.request;
  if (req === undefined) {
    throw new Error("Missing attachment request");
  }
  const link = links.continueRun(req, rows.broker);
  if (link instanceof Error) {
    throw link;
  }
  admitAndDispatchInitial(store, childPlan, {
    run: link.child,
    key: "open-child-key",
    capId: "drill",
    at: Date.now(),
  });
  const parentRow = rows.read("faulted-parent");
  if (parentRow === undefined) {
    throw new Error("Missing parent row");
  }
  rows.save({ ...parentRow, fault: "parent lost lease" });
  expect(subtreeRetirement(store, "faulted-parent").isSubtreeRetired).toBe(false);
  await managed.submit({ action: "recover", id: "faulted-parent" });
  expect(links.parent(link.child)?.state).toBe("cancelled");
  expect(rows.read(link.child)).toMatchObject({ settled: true, isRetired: true });
  expect(causalInspection(store, "faulted-parent")).toMatchObject({ isSubtreeRetired: true });
  abortController.abort();
});

test("programHost allows read-only inspection of child: and batch: IDs and refuses mutating actions", async () => {
  using dir = replayDirectory();
  const plans = buildChildAndParentPlans(dir.path);
  using store = new WorkflowStore(":memory:");
  const { linkChild, slot0Run, slot1Run } = seedNestedSubtree(store, plans);
  retireParentAndDescendants(store, plans.childPlan, { slot0Run, slot1Run });
  type ProgramResponder = NonNullable<Parameters<typeof standIn>[2]["program"]>;
  using _host = programHost(store, dir.path, {
    failed(error: unknown): never {
      throw error;
    },
    bind: (respond: ProgramResponder): ReturnType<typeof standIn> =>
      standIn(dir.path, [MANAGED_CAPABILITY.peerAuthority], { program: respond }),
  });
  const wf = connectPrograms(programAddress(dir.path), { token: HOST_TOKEN });
  expect(await wf.call("inspect", { id: linkChild })).toMatchObject({
    id: linkChild,
    isSubtreeRetired: false,
    unretired: [{ id: slot1Run, kind: "batch-slot", reason: "slot:quarantined" }],
  });
  expect(await wf.call("show", { id: linkChild, slotId: "slot-0" })).toMatchObject({
    isSubtreeRetired: true,
  });
  expect(await wf.call("inspect", { id: slot0Run })).toMatchObject({ id: slot0Run, isSubtreeRetired: true });
  expect(await wf.call("show", { id: slot0Run })).toMatchObject({ isSubtreeRetired: true });
  expect(await wf.call("replay", { id: slot0Run })).toMatchObject({
    phase: "closed",
    disposition: "success",
  });
  expect(await wf.call("cursors", { id: slot0Run })).toMatchObject({ revision: expect.any(Number) });
  for (const id of [linkChild, slot0Run]) {
    for (const action of ["cancel", "reconcile", "recover", "withdraw", "take", "archive"]) {
      await expect(wf.call(action, { id })).rejects.toThrow("invalid run id");
    }
  }
  await expect(wf.call("show", { id: "bad:prefix" })).rejects.toThrow("invalid run id");
});
