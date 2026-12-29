import type { ClientFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import {
  ATTEMPT_LEASE_MAX_TTL_MS,
  ATTEMPT_LEASES_CAPABILITY,
  ATTEMPT_LEASES_VERB,
  readAttemptLeaseReply,
  validBinding,
} from "@seatd/protocol/attempt-leases";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import { withDaemon } from "./daemon-connection.adapter.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";
import { heldToolState } from "./held-tool-state.adapter.ts";
import type { HeldTool, LeaseFenceRecord } from "./lifetime.types.ts";

const RENEW_WINDOW_MS = Math.floor(ATTEMPT_LEASE_MAX_TTL_MS / 2);
const LEASE_RENEW_DIVISOR = 3;
const LEASE_RENEW_INTERVAL_MS = Math.floor(ATTEMPT_LEASE_MAX_TTL_MS / LEASE_RENEW_DIVISOR);

interface AcquireLeaseOptions {
  readonly seat: string;
  readonly runId: string;
  readonly episodeId: string;
  readonly environmentId: string;
  readonly ttlMs: number;
  readonly limit?: Limit;
}

interface ReleaseLeaseOptions {
  readonly shouldReset: boolean;
  /** The run recorded that the lease's owner exited. */
  readonly hasExitProof?: boolean;
  /** The one run of the seat that owned the lease. The daemon is asked whether it saw that run end. */
  readonly owner?: HeldTool;
  readonly isClean: boolean;
  readonly limit?: Limit;
}

/** Only the four fields that fence a lease: the daemon refuses a request that carries any other. */
function fenceOf({ environmentId, leaseId, generation, fence }: LeaseFenceRecord): LeaseFenceRecord {
  return { environmentId, leaseId, generation, fence };
}

function readLeaseBinding({ lease }: JsonObject): LeaseFenceRecord {
  if (!(isJsonObjectValue(lease) && validBinding(lease))) {
    throw new Error("Invalid attempt lease binding in daemon reply");
  }
  return fenceOf(lease);
}

function recoverSameOwnerLease(
  { environments }: JsonObject,
  options: AcquireLeaseOptions,
): LeaseFenceRecord | undefined {
  if (!Array.isArray(environments)) {
    return undefined;
  }
  for (const entry of environments) {
    if (
      isJsonObjectValue(entry) &&
      validBinding(entry) &&
      entry.state === "leased" &&
      entry.environmentId === options.environmentId &&
      entry.runId === options.runId &&
      entry.episodeId === options.episodeId
    ) {
      return fenceOf(entry);
    }
  }
  return undefined;
}

function requireLeases(client: SeatdClient): void {
  if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
    throw new Error(
      `Daemon does not advertise ${ATTEMPT_LEASES_CAPABILITY}; exclusive mode requires attempt-leases support`,
    );
  }
}

function inspectEnvironment(
  client: SeatdClient,
  environmentId: string,
): Promise<Result<JsonObject, ClientFailure>> {
  return client.call(ATTEMPT_LEASES_VERB, {
    args: { action: "inspect", environmentId },
    read: readAttemptLeaseReply,
  });
}

/** Acquires a daemon `attempt-leases` exclusive fence when the daemon advertises `attempt-leases-v1`. */
async function acquireExclusiveLease(root: string, options: AcquireLeaseOptions): Promise<LeaseFenceRecord> {
  return await withDaemon(
    root,
    async (client) => {
      requireLeases(client);
      const reply = await client.call(ATTEMPT_LEASES_VERB, {
        args: {
          action: "reserve",
          seat: options.seat,
          runId: options.runId,
          episodeId: options.episodeId,
          environmentId: options.environmentId,
          ttlMs: Math.min(ATTEMPT_LEASE_MAX_TTL_MS, Math.max(1, options.ttlMs)),
        },
        read: readAttemptLeaseReply,
      });
      if (reply.ok) {
        return readLeaseBinding(reply.value);
      }
      const inspected = await inspectEnvironment(client, options.environmentId);
      if (inspected.ok) {
        const recovered = recoverSameOwnerLease(inspected.value, options);
        if (recovered !== undefined) {
          return recovered;
        }
      }
      throw new Error(`Exclusive attempt lease refused for ${options.environmentId}: ${reply.error.reason}`);
    },
    options.limit,
  );
}

// A successful waitExit can observe a normal process exit before the daemon
// receives release. Exit proof survives a writer restart; reset still requires the exact fence.
function interruptedOwner({ environments }: JsonObject, lease: LeaseFenceRecord): boolean {
  return (
    Array.isArray(environments) &&
    environments.some(
      (entry) =>
        isJsonObjectValue(entry) &&
        entry.state === "quarantined" &&
        (entry.endReason === "interrupted" || entry.endReason === "restart") &&
        entry.environmentId === lease.environmentId &&
        entry.leaseId === lease.leaseId &&
        entry.fence === lease.fence &&
        entry.generation === lease.generation,
    )
  );
}

// A retirement that ran out of time is tried again, and its first try may already have reset
// the lease. Only that reset frees an environment at the lease's own fence, and only a later
// reservation of the freed environment raises the fence past it.
function resetBefore({ environments }: JsonObject, lease: LeaseFenceRecord): boolean {
  return (
    Array.isArray(environments) &&
    environments.some(
      (entry) =>
        isJsonObjectValue(entry) &&
        entry.environmentId === lease.environmentId &&
        typeof entry.fence === "number" &&
        (entry.fence > lease.fence || (entry.state === "available" && entry.fence === lease.fence)),
    )
  );
}

/**
 * Whether the owner of an interrupted lease is proven gone: the run recorded its exit, or the daemon
 * saw the one run of its seat end. A tool that ends by itself before its release arrives is such an owner.
 */
async function isOwnerGone(
  client: SeatdClient,
  { hasExitProof, owner }: Pick<ReleaseLeaseOptions, "hasExitProof" | "owner">,
): Promise<boolean> {
  if (hasExitProof === true) {
    return true;
  }
  if (owner?.seat === undefined || owner.episode === undefined) {
    return false;
  }
  return (await heldToolState(client, owner)).state === "gone";
}

/** What a refused release means: the lease was reset before, its owner is proven gone, or it is still held. */
async function refusedRelease(
  client: SeatdClient,
  lease: LeaseFenceRecord,
  proof: Pick<ReleaseLeaseOptions, "hasExitProof" | "owner">,
): Promise<"reset" | "exited" | "quarantined"> {
  const inventory = await inspectEnvironment(client, lease.environmentId);
  if (inventory.ok && resetBefore(inventory.value, lease)) {
    return "reset";
  }
  if (inventory.ok && interruptedOwner(inventory.value, lease) && (await isOwnerGone(client, proof))) {
    return "exited";
  }
  await client.call(ATTEMPT_LEASES_VERB, {
    args: { action: "revoke", ...lease },
    read: readAttemptLeaseReply,
  });
  return "quarantined";
}

/** Releases or resets an exclusive lease; revokes/quarantines when `isClean` is false or reset fails. */
async function releaseExclusiveLease(
  root: string,
  lease: LeaseFenceRecord,
  options: ReleaseLeaseOptions,
): Promise<"released" | "reset" | "quarantined"> {
  return await withDaemon(
    root,
    async (client) => {
      if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
        return "released";
      }
      if (!options.isClean) {
        await client.call(ATTEMPT_LEASES_VERB, {
          args: { action: "revoke", ...lease },
          read: readAttemptLeaseReply,
        });
        return "quarantined";
      }
      const releaseReply = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "release", ...lease },
        read: readAttemptLeaseReply,
      });
      if (!releaseReply.ok) {
        const refused = await refusedRelease(client, lease, options);
        if (refused !== "exited") {
          return refused;
        }
      }
      if (!options.shouldReset) {
        return "released";
      }
      const resetReply = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "reset", ...lease },
        read: readAttemptLeaseReply,
      });
      if (!resetReply.ok) {
        return "quarantined";
      }
      return "reset";
    },
    options.limit,
  );
}

/** Verifies a persisted exclusive lease is still active and renews it within the renewal window. */
async function verifyAndRenewLease(
  root: string,
  lease: LeaseFenceRecord,
  options: { readonly ttlMs: number; readonly limit?: Limit },
): Promise<void> {
  await withDaemon(
    root,
    async (client) => {
      requireLeases(client);
      const inspected = await inspectEnvironment(client, lease.environmentId);
      if (!(inspected.ok && Array.isArray(inspected.value.environments))) {
        throw new Error(`Unable to verify exclusive lease for ${lease.environmentId}`);
      }
      const active = inspected.value.environments.find(
        (entry): entry is JsonObject & { expiresAtMs: number } =>
          isJsonObjectValue(entry) &&
          typeof entry.expiresAtMs === "number" &&
          entry.environmentId === lease.environmentId &&
          entry.state === "leased" &&
          entry.leaseId === lease.leaseId &&
          entry.fence === lease.fence,
      );
      if (active === undefined) {
        throw new Error(`Exclusive lease ${lease.leaseId} for ${lease.environmentId} is no longer active`);
      }
      const renewThreshold = Math.min(RENEW_WINDOW_MS, Math.floor(options.ttlMs / 2));
      if (active.expiresAtMs - Date.now() <= renewThreshold) {
        const renewReply = await client.call(ATTEMPT_LEASES_VERB, {
          args: {
            action: "renew",
            ...lease,
            ttlMs: Math.min(ATTEMPT_LEASE_MAX_TTL_MS, Math.max(1, options.ttlMs)),
            requestId: crypto.randomUUID(),
          },
          read: readAttemptLeaseReply,
        });
        if (!renewReply.ok) {
          throw new Error(
            `Exclusive lease renewal refused for ${lease.environmentId}: ${renewReply.error.reason}`,
          );
        }
      }
    },
    options.limit,
  );
}

export type { AcquireLeaseOptions, ReleaseLeaseOptions };
export {
  acquireExclusiveLease,
  fenceOf,
  inspectEnvironment,
  LEASE_RENEW_INTERVAL_MS,
  releaseExclusiveLease,
  requireLeases,
  verifyAndRenewLease,
};
