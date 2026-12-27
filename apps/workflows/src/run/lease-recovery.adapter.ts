import { ATTEMPT_LEASES_VERB, readAttemptLeaseReply } from "@seatd/protocol/attempt-leases";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { deterministicUuidV4 } from "./cluster-order.policy.ts";
import { withDaemon } from "./daemon-connection.adapter.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";
import { acquireExclusiveLease } from "./lease-fence.adapter.ts";
import type { LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";

interface Recovery {
  readonly root: string;
  readonly lease: LeaseFenceRecord;
  readonly seat: string;
  readonly runId: string;
  readonly episodeId: string;
  readonly limit: Limit;
}

function restarted(row: JsonObject, { lease, runId, episodeId }: Recovery): boolean {
  return (
    row.state === "quarantined" &&
    row.endReason === "restart" &&
    row.runId === runId &&
    row.episodeId === episodeId &&
    row.environmentId === lease.environmentId &&
    row.leaseId === lease.leaseId &&
    row.generation === lease.generation &&
    row.fence === lease.fence &&
    typeof row.expiresAtMs === "number" &&
    row.expiresAtMs > Date.now()
  );
}

/** Only restart quarantine for the still-live, exact generation may be handed
 * back. Reset compares the old fence; reserve advances it before any effect. */
async function handBack(options: Recovery): Promise<boolean> {
  const { root, seat, lease, limit } = options;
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
      const { environments } = inspected.value;
      if (
        !(
          Array.isArray(environments) &&
          environments.some((row) => isJsonObjectValue(row) && restarted(row, options))
        )
      ) {
        return false;
      }
      const current = await client.result({ seat });
      if (!current.ok || current.value.episode !== lease.generation || current.value.state === "exited") {
        throw new Error("Cannot restore a replaced lease owner");
      }
      const reset = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "reset", ...lease },
        read: readAttemptLeaseReply,
      });
      if (!reset.ok) {
        throw new Error(reset.error.reason);
      }
      return true;
    },
    limit,
  );
}

async function recoverLeases(
  row: Lifetime,
  { root, limit }: { root: string; limit: Limit },
): Promise<Lifetime> {
  const bindings = { ...row.leaseBindings };
  await Promise.all(
    Object.entries(bindings).map(async ([id, lease]) => {
      const live = row.capLives?.[id];
      if (!(live && "seat" in live) || live.episode !== lease.generation) {
        throw new Error("Cannot restore a different lease owner");
      }
      const options = {
        root,
        lease,
        limit,
        seat: live.seat,
        runId: deterministicUuidV4(["run", row.run]),
        episodeId: deterministicUuidV4(["episode", row.run, id]),
      };
      if (!(await handBack(options))) {
        return;
      }
      const next = await acquireExclusiveLease(root, {
        ...options,
        environmentId: lease.environmentId,
        ttlMs: limit.deadline - Date.now(),
      });
      if (!next || next.generation !== lease.generation || next.fence <= lease.fence) {
        throw new Error("Lease owner changed during recovery");
      }
      bindings[id] = next;
    }),
  );
  return { ...row, leaseBindings: bindings };
}

export { recoverLeases };
