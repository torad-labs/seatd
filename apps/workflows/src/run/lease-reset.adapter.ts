import {
  ATTEMPT_LEASES_CAPABILITY,
  ATTEMPT_LEASES_VERB,
  readAttemptLeaseReply,
} from "@seatd/protocol/attempt-leases";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";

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

/** Verifies `environmentId` is neither leased by another run nor quarantined before launching. */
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
        throw new Error(
          `Daemon does not advertise ${ATTEMPT_LEASES_CAPABILITY}; exclusive mode requires attempt-leases support`,
        );
      }
      const inspected = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "inspect", environmentId },
        read: readAttemptLeaseReply,
      });
      if (!(inspected.ok && Array.isArray(inspected.value.environments))) {
        throw new Error(`Unable to verify exclusive environment availability for ${environmentId}`);
      }
      for (const entry of inspected.value.environments) {
        checkAvailabilityEntry(entry, environmentId, options);
      }
    },
    options.limit,
  );
}

/** Resets a quarantined daemon attempt-lease for `environmentId`, if present. */
async function resetQuarantinedLease(root: string, environmentId: string, limit?: Limit): Promise<boolean> {
  if (limit !== undefined) {
    checkTime(limit);
  }
  return await withDaemon(
    root,
    async (client) => {
      if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
        return false;
      }
      const inspected = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "inspect", environmentId },
        read: readAttemptLeaseReply,
      });
      if (!(inspected.ok && Array.isArray(inspected.value.environments))) {
        return false;
      }
      let binding:
        | { readonly leaseId: string; readonly generation: string; readonly fence: number }
        | undefined;
      for (const entry of inspected.value.environments) {
        if (
          isJsonObjectValue(entry) &&
          entry.environmentId === environmentId &&
          entry.state === "quarantined" &&
          typeof entry.leaseId === "string" &&
          typeof entry.generation === "string" &&
          typeof entry.fence === "number"
        ) {
          binding = { leaseId: entry.leaseId, generation: entry.generation, fence: entry.fence };
          break;
        }
      }
      if (binding === undefined) {
        return false;
      }
      const resetReply = await client.call(ATTEMPT_LEASES_VERB, {
        args: {
          action: "reset",
          environmentId,
          leaseId: binding.leaseId,
          generation: binding.generation,
          fence: binding.fence,
        },
        read: readAttemptLeaseReply,
      });
      if (!resetReply.ok) {
        throw new Error(`Daemon refused attempt-lease reset for ${environmentId}: ${resetReply.error.kind}`);
      }
      return true;
    },
    limit,
  );
}

export { assertEnvironmentAvailable, resetQuarantinedLease };
