import type { Batch, ProgramPlan } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { SpawnedLoopStore } from "../src/adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../src/run/reactions.policy.ts";
import { waitSettledEndpoint } from "./_living-organism-driver.ts";
import {
  buildGatedChildPlan,
  buildSlowServiceChildPlan,
  buildSyncParentPlan,
  writeGatedWorkerScript,
} from "./_living-organism-sync-restart-plans.ts";
import { isolated } from "./_program-session.ts";

const POLL_MS = 15;
const POLL_DEADLINE_MS = 20_000;

async function waitForCondition(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + POLL_DEADLINE_MS;

  async function poll(): Promise<void> {
    if (await check()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await Bun.sleep(POLL_MS);
    return await poll();
  }

  await poll();
}

function launchDetachedParent(
  daemon: PlainDaemon,
  options: {
    readonly id: string;
    readonly plan: ProgramPlan;
    readonly subject: string;
    readonly disconnects: string[];
  },
): void {
  void daemon.host.programs
    .run({
      id: options.id,
      plan: JSON.parse(JSON.stringify(options.plan)),
      subject: options.subject,
    })
    .catch((error: unknown) => {
      options.disconnects.push(String(error));
    });
}

interface SyncRestartScenarioResult {
  readonly parentDisposition: string | undefined;
  readonly childDisposition: string;
  readonly successCount: number;
  readonly isReplayExact: boolean;
  readonly invocations: readonly string[];
  readonly loopState: string | undefined;
}

async function collectSyncOutcome(
  daemon: PlainDaemon,
  options: {
    readonly root: string;
    readonly parentId: string;
    readonly childId: string;
    readonly gateDir: string;
    readonly disconnects: readonly string[];
  },
): Promise<SyncRestartScenarioResult> {
  const settled = await waitSettledEndpoint(daemon, options.parentId);
  if (options.disconnects.some((msg) => msg.length === 0)) {
    throw new Error("Expected non-empty disconnect message when daemon was killed");
  }
  using store = new WorkflowStore(`${options.root}/workflows.sqlite`);
  const record = new SpawnedLoopStore(store).read(options.childId);
  const invocationsFile = Bun.file(`${options.gateDir}/invocations.log`);
  let text = "";
  if (await invocationsFile.exists()) {
    text = await invocationsFile.text();
  }
  return {
    parentDisposition: settled.cut.disposition,
    childDisposition: String(settled.cut.values?.childDisposition ?? ""),
    successCount: Number(settled.cut.values?.successCount ?? 0),
    isReplayExact: JSON.stringify(replay(settled.history)) === JSON.stringify(settled.cut),
    invocations: text.trim().split("\n").filter(Boolean).sort(),
    loopState: record?.state,
  };
}

async function runSingleSyncSigkillWhileWorking(): Promise<SyncRestartScenarioResult> {
  await using resources = new AsyncDisposableStack();
  const session = await isolated(resources);
  const { home, root } = session.daemon.place;
  const gateDir = `${home}/gate-single`;
  await Bun.write(`${gateDir}/.keep`, "");
  const script = await writeGatedWorkerScript(home);
  const childPlan = buildGatedChildPlan(home, { script, gateDir });
  const parentPlan = buildSyncParentPlan(home, {
    childPlan,
    allowedAction: "worker.compute",
    subRunId: "sync-single-child",
    maxChildren: 1,
    maxActions: 2,
  });
  const disconnects: string[] = [];
  launchDetachedParent(session.daemon, {
    id: "sync-single-parent",
    plan: parentPlan,
    subject: "p1",
    disconnects,
  });
  await waitForCondition(() => Bun.file(`${gateDir}/started-single-item.flag`).exists(), "single started");
  const reopened = await session.restart();
  await Bun.write(`${gateDir}/release.flag`, "1");
  return await collectSyncOutcome(reopened, {
    root,
    parentId: "sync-single-parent",
    childId: "sync-single-child",
    gateDir,
    disconnects,
  });
}

async function runBatchSyncSigkillWhileWorking(): Promise<SyncRestartScenarioResult> {
  await using resources = new AsyncDisposableStack();
  const session = await isolated(resources);
  const { home, root } = session.daemon.place;
  const gateDir = `${home}/gate-batch`;
  await Bun.write(`${gateDir}/.keep`, "");
  const script = await writeGatedWorkerScript(home);
  const childPlan = buildGatedChildPlan(home, { script, gateDir });
  const batch: Batch = {
    version: 1,
    capacity: 2,
    maxActions: 4,
    slots: [
      { id: "slot-a", subject: "alpha" },
      { id: "slot-b", subject: "beta" },
    ],
  };
  const parentPlan = buildSyncParentPlan(home, {
    childPlan,
    allowedAction: "worker.compute",
    subRunId: "sync-batch-child",
    batch,
    maxChildren: 2,
    maxActions: 4,
  });
  const disconnects: string[] = [];
  launchDetachedParent(session.daemon, {
    id: "sync-batch-parent",
    plan: parentPlan,
    subject: "pb",
    disconnects,
  });
  await waitForCondition(
    async () =>
      (await Bun.file(`${gateDir}/started-alpha.flag`).exists()) &&
      (await Bun.file(`${gateDir}/started-beta.flag`).exists()),
    "batch slots started",
  );
  const reopened = await session.restart();
  await Bun.write(`${gateDir}/release.flag`, "1");
  return await collectSyncOutcome(reopened, {
    root,
    parentId: "sync-batch-parent",
    childId: "sync-batch-child",
    gateDir,
    disconnects,
  });
}

async function runSingleSyncFinishedJustBeforeKill(): Promise<SyncRestartScenarioResult> {
  await using resources = new AsyncDisposableStack();
  const session = await isolated(resources);
  const { home, root } = session.daemon.place;
  const gateDir = `${home}/gate-finished`;
  await Bun.write(`${gateDir}/.keep`, "");
  const script = await writeGatedWorkerScript(home);
  const childPlan = buildSlowServiceChildPlan(home, { script, gateDir });
  const parentPlan = buildSyncParentPlan(home, {
    childPlan,
    allowedAction: "svc.compute",
    subRunId: "sync-finished-child",
    maxChildren: 1,
    maxActions: 2,
  });
  const disconnects: string[] = [];
  launchDetachedParent(session.daemon, {
    id: "sync-finished-parent",
    plan: parentPlan,
    subject: "pf",
    disconnects,
  });
  await waitForCondition(() => {
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const childRow = new Endpoints(store).read("sync-finished-child");
    const loops = new SpawnedLoopStore(store);
    const rec = loops.read("sync-finished-child");
    const hasReceipt =
      rec !== undefined && loops.readReceipt("sync-finished-parent", rec.operation) !== undefined;
    return Promise.resolve(childRow?.settled === true && !hasReceipt);
  }, "child settled before receipt");
  const reopened = await session.restart();
  return await collectSyncOutcome(reopened, {
    root,
    parentId: "sync-finished-parent",
    childId: "sync-finished-child",
    gateDir,
    disconnects,
  });
}

async function runAllSyncRestartScenarios(): Promise<readonly SyncRestartScenarioResult[]> {
  const single = await runSingleSyncSigkillWhileWorking();
  const batch = await runBatchSyncSigkillWhileWorking();
  const finished = await runSingleSyncFinishedJustBeforeKill();
  return [single, batch, finished];
}

export { runAllSyncRestartScenarios, waitForCondition };
