import { ATTEMPT_LEASES_VERB, readAttemptLeaseReply } from "@seatd/protocol/attempt-leases";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { capLaunchKey, deterministicUuidV4 } from "./cluster-order.policy.ts";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { inspectEndpoint } from "./endpoint.adapter.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";
import { acquireExclusiveLease } from "./lease-fence.adapter.ts";
import type { LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";

interface Recovery {
  readonly root: string;
  readonly lease: LeaseFenceRecord;
  readonly isRetiring: boolean;
  readonly isTerminalRead: boolean;
  readonly runId: string;
  readonly episodeId: string;
  readonly limit: Limit;
}

function sameOwner(row: JsonObject, { lease, runId, episodeId }: Recovery): boolean {
  return (
    row.runId === runId &&
    row.episodeId === episodeId &&
    row.environmentId === lease.environmentId &&
    row.leaseId === lease.leaseId &&
    row.generation === lease.generation &&
    row.fence === lease.fence
  );
}

function canReplayRelease(row: JsonObject, options: Recovery): boolean {
  return (
    options.isRetiring &&
    row.state === "quarantined" &&
    (row.endReason === "released" ||
      (options.isTerminalRead && (row.endReason === "interrupted" || row.endReason === "restart")))
  );
}

function recoveryState(
  { environments }: JsonObject,
  options: Recovery,
): "restart" | "leased" | "released" | "reset" {
  if (!Array.isArray(environments)) {
    throw new Error("Missing lease inventory");
  }
  const { lease, isRetiring } = options;
  const row = environments.find(
    (entry): entry is JsonObject => isJsonObjectValue(entry) && entry.environmentId === lease.environmentId,
  );
  if (row === undefined) {
    throw new Error("Missing environment for restart");
  }
  if (isRetiring && row.state === "available" && row.fence === lease.fence) {
    return "reset";
  }
  if (sameOwner(row, options)) {
    if (row.state === "leased") {
      return "leased";
    }
    if (canReplayRelease(row, options)) {
      return "released";
    }
    if (
      row.state === "quarantined" &&
      row.endReason === "restart" &&
      typeof row.expiresAtMs === "number" &&
      row.expiresAtMs > Date.now()
    ) {
      return "restart";
    }
  }
  throw new Error(
    `Lease recovery refused for ${lease.environmentId}: ${JSON.stringify({ state: row.state, reason: row.endReason, fence: row.fence })}`,
  );
}

/** Only restart quarantine for the still-live, exact generation may be handed
 * back. Reset compares the old fence; reserve advances it before any effect. */
async function handBack(row: Lifetime, id: string, options: Recovery): Promise<LeaseFenceRecord | undefined> {
  const { root, lease, limit } = options;
  return await withDaemon(
    root,
    async (client) => {
      const inspected = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "inspect", environmentId: lease.environmentId },
        read: readAttemptLeaseReply,
      });
      if (!inspected.ok) {
        throw new Error(inspected.error.reason);
      }
      const state = recoveryState(inspected.value, options);
      // A released owner can already be gone. Replay its idempotent release
      // and reset in teardown, but never release an available fence again.
      if (state === "reset") {
        return;
      }
      // No authority is reissued here. A pending waitExit still has to
      // produce a positive receipt for this exact generation before reset.
      if (state === "released") {
        return lease;
      }
      const { seat, expectedEpisode } = await owner(row, id, options);
      if (state === "leased") {
        return lease;
      }
      const current = await client.result({ seat });
      if (!current.ok || current.value.episode !== expectedEpisode || current.value.state !== "running") {
        throw new Error(`Cannot restore lease for ${seat}, expected live owner ${expectedEpisode}`);
      }
      const reset = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "reset", ...lease },
        read: readAttemptLeaseReply,
      });
      if (!reset.ok) {
        throw new Error(reset.error.reason);
      }
      return await reacquire(options, seat, expectedEpisode);
    },
    limit,
  );
}

/** Pipe adoption can allocate another seat episode. Require a managed
 * lineage proof, unchanged process source, child, assignment and binding before
 * resetting the old fence. A PTY must still be the original held episode. */
async function owner(
  row: Lifetime,
  id: string,
  { root, lease, limit }: { root: string; lease: LeaseFenceRecord; limit: Limit },
): Promise<{ seat: string; expectedEpisode: string }> {
  const live = row.capLives?.[id];
  if (!(live && "seat" in live)) {
    throw new Error("Missing lease owner");
  }
  if (live.kind === "terminal") {
    return { seat: live.seat, expectedEpisode: live.episode };
  }
  const cap = row.plan.caps?.find((candidate) => candidate.id === id);
  if (!cap || cap.kind === "daemon-stream" || cap.kind === "service") {
    throw new Error("Missing lease declaration");
  }
  const spec = {
    run: row.run,
    key: capLaunchKey(row.key, id),
    endpoint: cap.endpoint,
    deadline: limit.deadline,
  };
  const adopted = await inspectEndpoint(root, spec, { ...live, episode: lease.generation });
  if (adopted.status !== "ready" || adopted.episode === undefined) {
    throw new Error("Lease owner unavailable after restart");
  }
  return { seat: live.seat, expectedEpisode: adopted.episode };
}

async function reacquire(
  options: Recovery,
  seat: string,
  expectedEpisode: string,
): Promise<LeaseFenceRecord> {
  const { lease, root, limit } = options;
  const next = await acquireExclusiveLease(root, {
    seat,
    runId: options.runId,
    episodeId: options.episodeId,
    limit,
    environmentId: lease.environmentId,
    ttlMs: limit.deadline - Date.now(),
  });
  if (!next || next.generation !== expectedEpisode || next.fence <= lease.fence) {
    throw new Error("Lease owner changed during recovery");
  }
  return next;
}

async function recoverLeases(
  row: Lifetime,
  {
    root,
    limit,
    isRetiring,
    terminalReads,
  }: { root: string; limit: Limit; isRetiring?: boolean; terminalReads?: ReadonlySet<string> },
): Promise<Lifetime> {
  const bindings: Record<string, LeaseFenceRecord> = {};
  await Promise.all(
    Object.entries(row.leaseBindings ?? {}).map(async ([id, lease]) => {
      const live = row.capLives?.[id];
      if (live?.kind === "terminal" && live.episode !== lease.generation) {
        throw new Error("Terminal lease owner changed");
      }
      const isTerminalRead = terminalReads?.has(id) ?? false;
      const next = await handBack(row, id, {
        root,
        lease,
        limit,
        isRetiring: isTerminalRead || isRetiring === true,
        isTerminalRead,
        runId: deterministicUuidV4(["run", row.run]),
        episodeId: deterministicUuidV4(["episode", row.run, id]),
      });
      if (next) {
        bindings[id] = next;
      }
    }),
  );
  return { ...row, leaseBindings: bindings };
}

export { recoverLeases };
