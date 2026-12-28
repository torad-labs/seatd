import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { type SpawnedLoopRecord, SpawnedLoopStore } from "../src/adapters/sqlite/spawned-loops.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../src/run/reactions.policy.ts";
import { reasonsForOutcome, waitSettledEndpoint } from "./_living-organism-driver.ts";
import { snapshot } from "./_program-session.ts";

const POLL_WAIT_MS = 25;
const OWNER_WAIT_TIMEOUT_MS = 45_000;

interface SubprogramGrantVerdicts {
  readonly childDisposition: string | undefined;
  readonly isChildReplayExact: boolean;
  readonly childSpawnReasons: readonly string[];
  readonly childRunReasons: readonly string[];
  readonly grandDisposition: string | undefined;
  readonly isGrandReplayExact: boolean;
  readonly grandSpawnReasons: readonly string[];
  readonly grandRunReasons: readonly string[];
}

interface AttackerVerdict {
  readonly disposition: string | undefined;
  readonly spawnReasons: readonly string[];
  readonly cancelReasons: readonly string[];
  readonly runReasons: readonly string[];
}

interface OwnershipSqliteVerdicts {
  readonly topLoopEntry: SpawnedLoopRecord | undefined;
  readonly ownedLoopParent: string;
  readonly ownedLoopState: string;
  readonly attackers: readonly AttackerVerdict[];
}

interface OwnershipInspectionResult extends OwnershipSqliteVerdicts {
  readonly isProtectedStillWaiting: boolean;
  readonly protectedFinalDisposition: string | undefined;
  readonly ownerFinalDisposition: string | undefined;
}

function readStringValue(candidate: unknown): string {
  if (typeof candidate === "string") {
    return candidate;
  }
  return "";
}

function readSubprogramGrantVerdicts(root: string, childRunId: string): SubprogramGrantVerdicts {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const journal = reactions(store);
  const childCut = journal.read(childRunId).cut;
  const childHistory = journal.history(childRunId);
  const grandRunId = readStringValue(childCut.values?.grandId);
  const grandCut = journal.read(grandRunId).cut;
  const grandHistory = journal.history(grandRunId);
  return {
    childDisposition: childCut.disposition,
    isChildReplayExact: JSON.stringify(replay(childHistory)) === JSON.stringify(childCut),
    childSpawnReasons: reasonsForOutcome(childHistory, "loopSpawnFailed"),
    childRunReasons: reasonsForOutcome(childHistory, "subprogramFailed"),
    grandDisposition: grandCut.disposition,
    isGrandReplayExact: JSON.stringify(replay(grandHistory)) === JSON.stringify(grandCut),
    grandSpawnReasons: reasonsForOutcome(grandHistory, "loopSpawnFailed"),
    grandRunReasons: reasonsForOutcome(grandHistory, "subprogramFailed"),
  };
}

async function waitForOwnerChildSettled(daemon: PlainDaemon): Promise<string> {
  const deadline = Date.now() + OWNER_WAIT_TIMEOUT_MS;

  async function poll(): Promise<string> {
    const snap = await snapshot(daemon, "owner-root");
    const cid = readStringValue(snap.cut.values?.childId);
    if (snap.cut.phase === "waiting" && cid.startsWith("child:")) {
      return cid;
    }
    if (snap.endpoint.settled === true) {
      throw new Error(`owner-root settled early: ${snap.cut.disposition ?? "unknown"}`);
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for owner-root child attacker to settle");
    }
    await Bun.sleep(POLL_WAIT_MS);
    return await poll();
  }

  return await poll();
}

function readOwnershipSqliteVerdicts(root: string, childRunId: string): OwnershipSqliteVerdicts {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const journal = reactions(store);
  const loopStore = new SpawnedLoopStore(store);
  const topLoopEntry = loopStore.read("top-protected");
  const ownedLoop = loopStore.read("root-owned-loop");
  const grandRunId = readStringValue(journal.read(childRunId).cut.values?.grandId);
  const attackers = [childRunId, grandRunId].map((attackerId): AttackerVerdict => {
    const attackerHistory = journal.history(attackerId);
    return {
      disposition: journal.read(attackerId).cut.disposition,
      spawnReasons: reasonsForOutcome(attackerHistory, "loopSpawnFailed"),
      cancelReasons: reasonsForOutcome(attackerHistory, "loopCancelFailed"),
      runReasons: reasonsForOutcome(attackerHistory, "subprogramFailed"),
    };
  });
  return {
    topLoopEntry,
    ownedLoopParent: ownedLoop?.parent ?? "",
    ownedLoopState: ownedLoop?.state ?? "",
    attackers,
  };
}

async function inspectOwnershipAttackAndSettle(
  daemon: PlainDaemon,
  root: string,
): Promise<OwnershipInspectionResult> {
  const childRunId = await waitForOwnerChildSettled(daemon);
  const sqliteVerdicts = readOwnershipSqliteVerdicts(root, childRunId);
  const protectedSnap = await snapshot(daemon, "top-protected");
  await daemon.host.programs.keyed({
    id: "top-protected",
    scope: "targetControl",
    key: "release",
    event: "releaseTarget",
    eventId: "rel-1",
    payload: { cmd: "release" },
  });
  const settledProtected = await waitSettledEndpoint(daemon, "top-protected");
  await daemon.host.programs.keyed({
    id: "owner-root",
    scope: "ownerControl",
    key: "done",
    event: "finishOwner",
    eventId: "fin-1",
    payload: { cmd: "done" },
  });
  const settledOwner = await waitSettledEndpoint(daemon, "owner-root");
  return {
    ...sqliteVerdicts,
    isProtectedStillWaiting:
      protectedSnap.endpoint.settled === undefined &&
      protectedSnap.endpoint.cancelled === undefined &&
      protectedSnap.cut.phase === "waiting",
    protectedFinalDisposition: settledProtected.cut.disposition,
    ownerFinalDisposition: settledOwner.cut.disposition,
  };
}

interface OpenChildVerdicts {
  readonly disposition: string | undefined;
  readonly refusals: unknown;
  readonly isReplayExact: boolean;
  readonly grandReasons: readonly string[];
  readonly linkStates: readonly string[];
}

function readOpenChildVerdicts(root: string, childRunId: string): OpenChildVerdicts {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const childJournal = reactions(store);
  const childCut = childJournal.read(childRunId).cut;
  const childHistory = childJournal.history(childRunId);
  return {
    disposition: childCut.disposition,
    refusals: childCut.values?.refusals,
    isReplayExact: JSON.stringify(replay(childHistory)) === JSON.stringify(childCut),
    grandReasons: reasonsForOutcome(childHistory, "grandRefused"),
    linkStates: new Links(store).list(childRunId).map((link) => link.state),
  };
}

export { inspectOwnershipAttackAndSettle, readOpenChildVerdicts, readSubprogramGrantVerdicts };
