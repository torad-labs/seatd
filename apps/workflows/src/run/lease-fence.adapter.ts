import {
  ATTEMPT_LEASE_MAX_TTL_MS,
  ATTEMPT_LEASES_CAPABILITY,
  ATTEMPT_LEASES_VERB,
  readAttemptLeaseReply,
} from "@seatd/protocol/attempt-leases";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import type { LeaseFenceRecord } from "./lifetime.types.ts";

const SEAT_GENERATION_RE = /^seat_[0-9]+$/u;
const RENEW_WINDOW_MS = Math.floor(ATTEMPT_LEASE_MAX_TTL_MS / 2);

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
  readonly isClean: boolean;
  readonly limit?: Limit;
}

function isSeatGeneration(value: string): value is `seat_${number}` {
  return SEAT_GENERATION_RE.test(value);
}

function readLeaseBinding(reply: JsonObject): LeaseFenceRecord {
  const { lease } = reply;
  if (
    !isJsonObjectValue(lease) ||
    typeof lease.environmentId !== "string" ||
    typeof lease.leaseId !== "string" ||
    typeof lease.generation !== "string" ||
    !isSeatGeneration(lease.generation) ||
    typeof lease.fence !== "number"
  ) {
    throw new Error("Invalid attempt lease binding in daemon reply");
  }
  return {
    environmentId: lease.environmentId,
    leaseId: lease.leaseId,
    generation: lease.generation,
    fence: lease.fence,
  };
}

function recoverSameOwnerLease(
  reply: JsonObject,
  options: AcquireLeaseOptions,
): LeaseFenceRecord | undefined {
  const { environments } = reply;
  if (!Array.isArray(environments)) {
    return undefined;
  }
  const active = environments.find(
    (entry): entry is JsonObject =>
      isJsonObjectValue(entry) &&
      entry.state === "leased" &&
      entry.environmentId === options.environmentId &&
      entry.runId === options.runId &&
      entry.episodeId === options.episodeId,
  );
  if (
    active === undefined ||
    typeof active.leaseId !== "string" ||
    typeof active.generation !== "string" ||
    !isSeatGeneration(active.generation) ||
    typeof active.fence !== "number"
  ) {
    return undefined;
  }
  return {
    environmentId: options.environmentId,
    leaseId: active.leaseId,
    generation: active.generation,
    fence: active.fence,
  };
}

/**
 * Acquires a daemon `attempt-leases` exclusive fence for a mutable endpoint.
 * Returns `undefined` only when the daemon does not advertise `attempt-leases-v1`.
 */
async function acquireExclusiveLease(
  root: string,
  options: AcquireLeaseOptions,
): Promise<LeaseFenceRecord | undefined> {
  if (options.limit !== undefined) {
    checkTime(options.limit);
  }
  return await withDaemon(
    root,
    async (client) => {
      if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
        return;
      }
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
      const inspected = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "inspect", environmentId: options.environmentId },
        read: readAttemptLeaseReply,
      });
      if (inspected.ok) {
        const recovered = recoverSameOwnerLease(inspected.value, options);
        if (recovered !== undefined) {
          return recovered;
        }
      }
      throw new Error(`Exclusive attempt lease refused for ${options.environmentId}: ${reply.error.kind}`);
    },
    options.limit,
  );
}

/**
 * Releases or resets an exclusive daemon `attempt-leases` fence.
 * When `isClean` is false or reset fails, revokes/quarantines the environment rather than reusing dirty state.
 */
async function releaseExclusiveLease(
  root: string,
  lease: LeaseFenceRecord,
  options: ReleaseLeaseOptions,
): Promise<"released" | "reset" | "quarantined"> {
  if (options.limit !== undefined) {
    checkTime(options.limit);
  }
  return await withDaemon(
    root,
    async (client) => {
      if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
        return "released";
      }
      const bindingArgs: JsonObject = {
        environmentId: lease.environmentId,
        leaseId: lease.leaseId,
        generation: lease.generation,
        fence: lease.fence,
      };
      if (!options.isClean) {
        await client.call(ATTEMPT_LEASES_VERB, {
          args: { action: "revoke", ...bindingArgs },
          read: readAttemptLeaseReply,
        });
        return "quarantined";
      }
      const releaseReply = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "release", ...bindingArgs },
        read: readAttemptLeaseReply,
      });
      if (!releaseReply.ok) {
        await client.call(ATTEMPT_LEASES_VERB, {
          args: { action: "revoke", ...bindingArgs },
          read: readAttemptLeaseReply,
        });
        return "quarantined";
      }
      if (!options.shouldReset) {
        return "released";
      }
      const resetReply = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "reset", ...bindingArgs },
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

function checkAvailabilityEntry(
  entry: JsonValue,
  environmentId: string,
  owner: { readonly runId: string; readonly episodeId: string },
): void {
  if (!isJsonObjectValue(entry) || entry.environmentId !== environmentId) {
    return;
  }
  if (entry.state === "quarantined") {
    throw new Error(`Exclusive environment ${environmentId} is quarantined and requires reset`);
  }
  if (entry.state === "leased" && (entry.runId !== owner.runId || entry.episodeId !== owner.episodeId)) {
    throw new Error(`Exclusive environment ${environmentId} is already leased by another run`);
  }
}

/**
 * Verifies that `environmentId` is not currently leased by another run or quarantined
 * BEFORE launching a new exclusive process.
 */
async function assertEnvironmentAvailable(
  root: string,
  environmentId: string,
  options: { readonly runId: string; readonly episodeId: string; readonly limit?: Limit },
): Promise<void> {
  if (options.limit !== undefined) {
    checkTime(options.limit);
  }
  await withDaemon(
    root,
    async (client) => {
      if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
        return;
      }
      const inspected = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "inspect", environmentId },
        read: readAttemptLeaseReply,
      });
      if (!(inspected.ok && Array.isArray(inspected.value.environments))) {
        return;
      }
      for (const entry of inspected.value.environments) {
        checkAvailabilityEntry(entry, environmentId, options);
      }
    },
    options.limit,
  );
}

/**
 * Verifies a persisted exclusive lease is still active (same `leaseId` and `fence`) and renews it
 * if its expiry is within the renewal window. Fails closed if the lease expired, was revoked, or was superseded.
 */
async function verifyAndRenewLease(
  root: string,
  lease: LeaseFenceRecord,
  options: { readonly ttlMs: number; readonly limit?: Limit },
): Promise<void> {
  if (options.limit !== undefined) {
    checkTime(options.limit);
  }
  await withDaemon(
    root,
    async (client) => {
      if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
        return;
      }
      const inspected = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "inspect", environmentId: lease.environmentId },
        read: readAttemptLeaseReply,
      });
      if (!(inspected.ok && Array.isArray(inspected.value.environments))) {
        throw new Error(`Unable to verify exclusive lease for ${lease.environmentId}`);
      }
      const active = inspected.value.environments.find(
        (entry): entry is JsonObject =>
          isJsonObjectValue(entry) &&
          entry.environmentId === lease.environmentId &&
          entry.state === "leased" &&
          entry.leaseId === lease.leaseId &&
          entry.fence === lease.fence,
      );
      if (active === undefined) {
        throw new Error(`Exclusive lease ${lease.leaseId} for ${lease.environmentId} is no longer active`);
      }
      let expiresAtMs = 0;
      if (typeof active.expiresAtMs === "number") {
        ({ expiresAtMs } = active);
      }
      const renewThreshold = Math.min(RENEW_WINDOW_MS, Math.floor(options.ttlMs / 2));
      if (expiresAtMs - Date.now() <= renewThreshold) {
        const renewReply = await client.call(ATTEMPT_LEASES_VERB, {
          args: {
            action: "renew",
            environmentId: lease.environmentId,
            leaseId: lease.leaseId,
            generation: lease.generation,
            fence: lease.fence,
            ttlMs: Math.min(ATTEMPT_LEASE_MAX_TTL_MS, Math.max(1, options.ttlMs)),
            requestId: crypto.randomUUID(),
          },
          read: readAttemptLeaseReply,
        });
        if (!renewReply.ok) {
          throw new Error(
            `Exclusive lease renewal refused for ${lease.environmentId}: ${renewReply.error.kind}`,
          );
        }
      }
    },
    options.limit,
  );
}

export type { AcquireLeaseOptions, ReleaseLeaseOptions };
export { acquireExclusiveLease, assertEnvironmentAvailable, releaseExclusiveLease, verifyAndRenewLease };
