import { expect, test } from "bun:test";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../src/run/reactions.policy.ts";
import {
  TWO_SLOT_BATCH,
  waitForBatchSettledInStore,
  waitForChildRetiredInStore,
  waitForHeldBatchSlot,
} from "./_late-cleanup-batch.ts";
import { runDirectCallerDeferredRetirementProbe } from "./_late-cleanup-direct.ts";
import { buildLateCleanupParentPlan, readPeerEvents, waitForPeerEvent } from "./_late-cleanup-restart.ts";
import { isolated, LIMIT_MS, waitSettledEndpoint } from "./_program-session.ts";

const CLEANUP_2S_MS = 2000;
const SHORT_CLEANUP_MS = 400;
const GATED_CLEANUP_MS = 250;
const SIGTERM_OVERRUN_MS = 1400;
const OVERRUN_SIGTERM_HOLD_MS = 6500;
const SHORT_CHILD_TIMEOUT_MS = 6000;
const WORK_BEFORE_DEADLINE_MS = 100;
const EXPECTED_ANSWER = 42;
const EXPECTED_PARENT_VALUES: Readonly<Record<string, string | number>> = {
  childTrail: "child-ok",
  childAnswer: EXPECTED_ANSWER,
  failReason: "",
};
const EXPECTED_COMPLETED_BATCH: Awaited<ReturnType<typeof waitForBatchSettledInStore>> = {
  slotStates: ["settled", "settled"],
  slotDispositions: ["success", "success"],
  childIsRetired: true,
  childIsRetiring: undefined,
  childCleanup: "proven",
  childDisposition: "success",
  isJobTwoAfterJobOneExit: true,
};

test(
  "a child tool that finishes while the daemon is down keeps its finished result at a 2s cleanup allowance",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const plan = await buildLateCleanupParentPlan({
      home,
      cleanupMs: CLEANUP_2S_MS,
      sigtermHoldMs: 0,
    });

    const interrupted = Promise.allSettled([
      daemon.host.programs.run({
        id: "parent-2s",
        plan: JSON.parse(JSON.stringify(plan)),
        subject: "restart-2s",
      }),
    ]);

    await waitForPeerEvent(home, "start", { name: "work" });
    await daemon.kill();
    await interrupted;

    await Bun.write(`${home}/release`, "go");
    await waitForPeerEvent(home, "end", { name: "work" });

    const reopened = await session.restart();
    const settled = await waitSettledEndpoint(reopened, "parent-2s");
    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values).toMatchObject(EXPECTED_PARENT_VALUES);
    expect(replay(settled.history)).toEqual(settled.cut);

    const workCalls = (await readPeerEvents(home)).filter(
      (entry) => entry.ev === "start" && entry.name === "work",
    );
    expect(workCalls).toHaveLength(1);

    let childId = "";
    {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const [childLink] = new Links(store).list("parent-2s");
      expect(childLink?.state).toBe("returned");
      expect(childLink?.result).toMatchObject({
        status: "success",
        value: { trail: "child-ok", answer: EXPECTED_ANSWER },
      });
      childId = childLink?.child ?? "";
    }
    await waitForChildRetiredInStore(root, childId);
  },
  LIMIT_MS,
);

test(
  "a recorded finished result survives a post-restart tool shutdown that overruns cleanupMs",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const plan = await buildLateCleanupParentPlan({
      home,
      cleanupMs: SHORT_CLEANUP_MS,
      sigtermHoldMs: SIGTERM_OVERRUN_MS,
    });

    const interrupted = Promise.allSettled([
      daemon.host.programs.run({
        id: "parent-overrun",
        plan: JSON.parse(JSON.stringify(plan)),
        subject: "restart-overrun",
      }),
    ]);

    await waitForPeerEvent(home, "start", { name: "work" });
    await daemon.kill();
    await interrupted;

    await Bun.write(`${home}/release`, "go");
    await waitForPeerEvent(home, "end", { name: "work" });

    const reopened = await session.restart();
    const settled = await waitSettledEndpoint(reopened, "parent-overrun");
    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values).toMatchObject(EXPECTED_PARENT_VALUES);
    expect(replay(settled.history)).toEqual(settled.cut);

    let childId = "";
    {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const [childLink] = new Links(store).list("parent-overrun");
      expect(childLink?.state).toBe("returned");
      childId = childLink?.child ?? "";
    }
    await waitForChildRetiredInStore(root, childId);
  },
  LIMIT_MS,
);

test(
  "a recorded finished result survives late cleanup and child timeout overrun without a daemon restart",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const plan = await buildLateCleanupParentPlan({
      home,
      cleanupMs: SHORT_CLEANUP_MS,
      sigtermHoldMs: OVERRUN_SIGTERM_HOLD_MS,
      workHoldMs: WORK_BEFORE_DEADLINE_MS,
      childTimeoutMs: SHORT_CHILD_TIMEOUT_MS,
    });

    await daemon.host.programs.run({
      id: "parent-live-overrun",
      plan: JSON.parse(JSON.stringify(plan)),
      subject: "live-overrun",
    });

    const settled = await waitSettledEndpoint(daemon, "parent-live-overrun");
    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values).toMatchObject(EXPECTED_PARENT_VALUES);
    expect(replay(settled.history)).toEqual(settled.cut);

    let childId = "";
    {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const [childLink] = new Links(store).list("parent-live-overrun");
      expect(childLink?.state).toBe("returned");
      childId = childLink?.child ?? "";
    }
    await waitForChildRetiredInStore(root, childId);
  },
  LIMIT_MS,
);

test(
  "a tool that does not exit within its allowance returns its result while keeping its batch slot charged until gone",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const plan = await buildLateCleanupParentPlan({
      home,
      cleanupMs: GATED_CLEANUP_MS,
      sigtermHoldMs: 0,
      isJobOneExitGated: true,
    });

    const batchPromise = daemon.host.programs.batch({
      id: "gated-batch-live",
      plan: JSON.parse(JSON.stringify(plan)),
      batch: JSON.parse(JSON.stringify(TWO_SLOT_BATCH)),
    });

    await waitForPeerEvent(home, "sigterm", { name: "job-1" });
    const held = await waitForHeldBatchSlot(root, home, { batchId: "gated-batch-live" });
    expect(held.parentValues).toMatchObject(EXPECTED_PARENT_VALUES);
    expect(held.childIsRetired).toBe(false);
    expect(held.childIsRetiring).toBe(true);
    expect(held.childCleanup).toBe("pending");
    expect(held.slotStates).toEqual(["active", "queued"]);
    expect(held.jobTwoEventCount).toBe(0);

    await Bun.write(`${home}/allow-exit-1`, "exit");
    await batchPromise;
    const completed = await waitForBatchSettledInStore(root, home, {
      batchId: "gated-batch-live",
      childRun: held.childRun,
    });
    expect(completed).toEqual(EXPECTED_COMPLETED_BATCH);
  },
  LIMIT_MS,
);

test(
  "a charged deferred-retirement batch slot frees itself and runs the next job after a daemon kill and restart",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const plan = await buildLateCleanupParentPlan({
      home,
      cleanupMs: GATED_CLEANUP_MS,
      sigtermHoldMs: 0,
      isJobOneExitGated: true,
    });

    const interrupted = Promise.allSettled([
      daemon.host.programs.batch({
        id: "gated-batch-restart",
        plan: JSON.parse(JSON.stringify(plan)),
        batch: JSON.parse(JSON.stringify(TWO_SLOT_BATCH)),
      }),
    ]);

    await waitForPeerEvent(home, "sigterm", { name: "job-1" });
    const held = await waitForHeldBatchSlot(root, home, { batchId: "gated-batch-restart" });
    expect(held.parentValues).toMatchObject(EXPECTED_PARENT_VALUES);
    expect(held.childIsRetired).toBe(false);
    expect(held.childIsRetiring).toBe(true);
    expect(held.childCleanup).toBe("pending");
    expect(held.slotStates).toEqual(["active", "queued"]);
    expect(held.jobTwoEventCount).toBe(0);

    await daemon.kill();
    await interrupted;

    await Bun.write(`${home}/allow-exit-1`, "exit");
    await waitForPeerEvent(home, "exited", { name: "job-1" });

    await session.restart();
    const completed = await waitForBatchSettledInStore(root, home, {
      batchId: "gated-batch-restart",
      childRun: held.childRun,
    });
    expect(completed).toEqual(EXPECTED_COMPLETED_BATCH);
  },
  LIMIT_MS,
);

test(
  "a direct caller of seatd run or reconcile waits for final disposition while inspect shows settling",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const verdict = await runDirectCallerDeferredRetirementProbe(daemon);
    expect(verdict).toMatchObject({
      inspectWhileRetiring: {
        phase: "closed",
        cleanup: "pending",
        disposition: "settling",
        status: "settling",
      },
      isCliResolvedWhileSettling: false,
      isReconcileResolvedWhileSettling: false,
      cliResult: {
        id: "direct-deferred",
        cut: {
          phase: "closed",
          cleanup: "proven",
          disposition: "success",
          values: { answer: EXPECTED_ANSWER },
        },
      },
      reconcileResult: { cut: { phase: "closed", cleanup: "proven", disposition: "success" } },
      finalInspect: { phase: "closed", cleanup: "proven", disposition: "success" },
      isFinalEndpointRetired: true,
    });
    expect(verdict).not.toHaveProperty("cliResult.cut.pendingDisposition");
  },
  LIMIT_MS,
);
