import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { SpawnedLoopStore } from "../src/adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { capLaunchKey } from "../src/run/cluster-order.policy.ts";
import { command } from "../src/run/managed.adapter.ts";
import type { History } from "../src/run/reactions.policy.ts";
import {
  type isolated,
  type Snapshot,
  snapshot,
  waitSettledEndpoint,
  waitUntil,
} from "./_program-session.ts";

interface CapturedLoopKeys {
  readonly rootWorkerKey: string;
  readonly alphaWorkerKey: string;
  readonly alphaNestedKey: string;
  readonly betaWorkerKey: string;
  readonly betaNestedKey: string;
  readonly alphaServiceKey: string;
  readonly betaServiceKey: string;
}

async function waitPhase(daemon: PlainDaemon, runId: string, targetPhase: string): Promise<Snapshot> {
  return await waitUntil(`${runId} phase=${targetPhase}`, async () => {
    try {
      const snap = await snapshot(daemon, runId);
      if (snap.cut.phase === targetPhase) {
        return snap;
      }
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
    }
  });
}

function workerLaunchKeyOf(snap: Snapshot, capId: string): string {
  if (!snap.endpoint.capLives?.[capId]) {
    throw new Error(`Missing live capability ${capId}`);
  }
  return capLaunchKey(snap.endpoint.key, capId);
}

async function inspectStatuses(root: string, keys: readonly string[]): Promise<string[]> {
  const statuses: string[] = [];
  for (const launchKey of keys) {
    statuses.push((await command(root, { op: "inspect", launchKey })).status);
  }
  return statuses;
}

async function captureLiveLoopKeys(daemon: PlainDaemon, root: string): Promise<CapturedLoopKeys> {
  await waitPhase(daemon, "living-root", "waiting");
  const alphaSnap = await waitPhase(daemon, "loop-alpha", "waiting");
  const alphaNestedSnap = await waitPhase(daemon, "loop-alpha-nested", "waiting");
  const betaSnap = await waitPhase(daemon, "loop-beta", "waiting");
  const betaNestedSnap = await waitPhase(daemon, "loop-beta-nested", "waiting");
  const rootSnap = await snapshot(daemon, "living-root");

  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const rows = new Endpoints(store);
  return {
    rootWorkerKey: workerLaunchKeyOf(rootSnap, "rootWorker"),
    alphaWorkerKey: workerLaunchKeyOf(alphaSnap, "alphaWorker"),
    alphaNestedKey: workerLaunchKeyOf(alphaNestedSnap, "alphaNestedWorker"),
    betaWorkerKey: workerLaunchKeyOf(betaSnap, "betaWorker"),
    betaNestedKey: workerLaunchKeyOf(betaNestedSnap, "betaNestedWorker"),
    alphaServiceKey: rows.readServiceEndpoint("alpha-svc")?.key ?? "",
    betaServiceKey: rows.readServiceEndpoint("beta-svc")?.key ?? "",
  };
}

async function pruneAlphaBranch(
  daemon: PlainDaemon,
  root: string,
  options: { readonly keys: CapturedLoopKeys },
): Promise<{
  readonly isAlphaSettled: boolean;
  readonly isAlphaNestedSettled: boolean;
  readonly closedStatuses: string[];
  readonly hasAlphaService: boolean;
  readonly alphaTicketCount: number;
  readonly survivingBetaKey: string;
}> {
  const { keys } = options;
  await daemon.host.programs.keyed({
    id: "living-root",
    scope: "control",
    key: "prune-1",
    event: "pruneAlpha",
    eventId: "cmd-prune-1",
    payload: { cmd: "prune-1" },
  });
  await waitUntil("loop-alpha cancelled on root", async () => {
    const snap = await snapshot(daemon, "living-root");
    if (snap.cut.phase === "waiting" && snap.cut.values?.cancelledLoop === "loop-alpha") {
      return snap;
    }
  });
  const closedStatuses = await inspectStatuses(root, [
    keys.alphaWorkerKey,
    keys.alphaNestedKey,
    keys.alphaServiceKey,
  ]);
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const rows = new Endpoints(store);
  return {
    isAlphaSettled: (await snapshot(daemon, "loop-alpha")).endpoint.settled === true,
    isAlphaNestedSettled: (await snapshot(daemon, "loop-alpha-nested")).endpoint.settled === true,
    closedStatuses,
    hasAlphaService: rows.readServiceEndpoint("alpha-svc") !== undefined,
    alphaTicketCount: rows.listServiceTickets("alpha-svc").length,
    survivingBetaKey: rows.readServiceEndpoint("beta-svc")?.key ?? "",
  };
}

async function restartTickAndSettleRoot(
  session: Awaited<ReturnType<typeof isolated>>,
  root: string,
  options: { readonly keys: CapturedLoopKeys },
): Promise<{
  readonly rootDisposition: string;
  readonly isBetaRetired: boolean;
  readonly isBetaNestedRetired: boolean;
  readonly closedStatuses: string[];
  readonly hasBetaService: boolean;
  readonly openLoopCount: number;
}> {
  const { keys } = options;
  const daemon = await session.restart();
  await daemon.host.programs.keyed({
    id: "loop-beta",
    scope: "loopControl",
    key: "tick-after-restart",
    event: "tick",
    eventId: "beta-tick-2",
    payload: { cmd: "tick-after-restart" },
  });
  await waitUntil("loop-beta tick 2 after restart", async () => {
    const snap = await snapshot(daemon, "loop-beta");
    if (snap.cut.phase === "waiting" && snap.cut.values?.ticks === 2) {
      return snap;
    }
  });
  await daemon.host.programs.keyed({
    id: "living-root",
    scope: "control",
    key: "finish-1",
    event: "finishOrganism",
    eventId: "cmd-finish-1",
    payload: { cmd: "finish-1" },
  });
  const rootSnap = await waitSettledEndpoint(daemon, "living-root");
  const betaSnap = await waitSettledEndpoint(daemon, "loop-beta");
  const betaNestedSnap = await waitSettledEndpoint(daemon, "loop-beta-nested");
  const closedStatuses = await inspectStatuses(root, [
    keys.rootWorkerKey,
    keys.betaWorkerKey,
    keys.betaNestedKey,
    keys.betaServiceKey,
  ]);
  using finalStore = new WorkflowStore(`${root}/workflows.sqlite`);
  const finalRows = new Endpoints(finalStore);
  return {
    rootDisposition: String(rootSnap.cut.disposition ?? ""),
    isBetaRetired: betaSnap.endpoint.isRetired === true,
    isBetaNestedRetired: betaNestedSnap.endpoint.isRetired === true,
    closedStatuses,
    hasBetaService: finalRows.readServiceEndpoint("beta-svc") !== undefined,
    openLoopCount: new SpawnedLoopStore(finalStore).openLoops().length,
  };
}

function reasonsForOutcome(history: History, outcome: string): string[] {
  const reasons: string[] = [];
  for (const entry of history.entries) {
    if (entry.input.kind === "receipt" && entry.input.receipt.outcome === outcome) {
      reasons.push(String(entry.input.receipt.fields?.reason ?? ""));
    }
  }
  return reasons;
}

export {
  captureLiveLoopKeys,
  inspectStatuses,
  pruneAlphaBranch,
  reasonsForOutcome,
  restartTickAndSettleRoot,
};
