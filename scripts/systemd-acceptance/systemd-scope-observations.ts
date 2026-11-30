import type { SeatdClient } from "../../packages/client/src/seatd-client.ts";
import type { StatusResult } from "../../packages/protocol/src/verb-results-status.ts";
import type { SessionInspection } from "../../packages/protocol/src/verb-session-identity.ts";
import { processRecord, requireProof, type ScopeProofRig, unwrap, waitFor } from "./systemd-scope-rig.ts";

const MAX_ANCESTRY = 64;

interface WorkerRecord {
  readonly pid: number;
  readonly session: number;
  readonly paths: readonly string[];
}

function readWorker(rig: ScopeProofRig): Promise<WorkerRecord> {
  return waitFor("the detached writer's descriptors", async () => {
    const file = Bun.file(`${rig.work}/writer.json`);
    if (await file.exists()) {
      const record: WorkerRecord = await file.json();
      return record;
    }
  });
}

function assertDetached(leader: number, worker: number): Promise<readonly number[]> {
  const ancestry: number[] = [];
  const visit = async (cursor: number): Promise<readonly number[]> => {
    if (cursor <= 1) {
      return ancestry;
    }
    requireProof(ancestry.length < MAX_ANCESTRY, "Detached ancestry exceeds the observation bound");
    requireProof(cursor !== leader, "Writer still belongs to the leader's descendant tree");
    const current = await processRecord(cursor);
    ancestry.push(cursor);
    return visit(current.parent);
  };
  return visit(worker);
}

async function inspectWhen(
  client: SeatdClient,
  request: { readonly seat: string; readonly state: SessionInspection["state"] },
): Promise<SessionInspection> {
  let latest: SessionInspection | undefined;
  try {
    return await waitFor(`session inspection ${request.state}`, async () => {
      latest = unwrap(await client.sessionInspect(request.seat));
      if (latest.state === request.state) {
        return latest;
      }
    });
  } catch (error) {
    throw new Error(`${String(error)}; last inspection: ${JSON.stringify(latest)}`, { cause: error });
  }
}

async function statusWhen(
  client: SeatdClient,
  request: { readonly seat: string; accepts(status: StatusResult): boolean },
): Promise<StatusResult> {
  let latest: StatusResult | undefined;
  try {
    return await waitFor("public status evidence", async () => {
      latest = unwrap(await client.status(request.seat));
      if (request.accepts(latest)) {
        return latest;
      }
    });
  } catch (error) {
    throw new Error(`${String(error)}; last activity: ${JSON.stringify(latest?.activity)}`, { cause: error });
  }
}

function isProcessGone(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return error.code === "ENOENT" || error.code === "ESRCH";
  }
  return false;
}

function waitForGone(pid: number): Promise<boolean> {
  return waitFor("the detached writer to exit", async () => {
    try {
      if ((await processRecord(pid)).state === "Z") {
        return true;
      }
    } catch (error) {
      if (isProcessGone(error)) {
        return true;
      }
      throw error;
    }
  });
}

export type { WorkerRecord };
export { assertDetached, inspectWhen, readWorker, statusWhen, waitForGone };
