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
      let fence: number | undefined;
      for (const entry of inspected.value.environments) {
        if (
          isJsonObjectValue(entry) &&
          entry.environmentId === environmentId &&
          entry.state === "quarantined" &&
          typeof entry.fence === "number"
        ) {
          ({ fence } = entry);
          break;
        }
      }
      if (fence === undefined) {
        return false;
      }
      const resetReply = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "reset", environmentId, fence },
        read: readAttemptLeaseReply,
      });
      return resetReply.ok;
    },
    limit,
  );
}

export { assertEnvironmentAvailable, resetQuarantinedLease };
