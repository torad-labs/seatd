import {
  ATTEMPT_LEASES_CAPABILITY,
  ATTEMPT_LEASES_VERB,
  readAttemptLeaseReply,
  validBinding,
} from "@seatd/protocol/attempt-leases";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { withDaemon } from "./daemon-connection.adapter.ts";
import type { Limit } from "./endpoint-wait.adapter.ts";
import { fenceOf, inspectEnvironment, requireLeases } from "./lease-fence.adapter.ts";
import type { LeaseFenceRecord } from "./lifetime.types.ts";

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
  await withDaemon(
    root,
    async (client) => {
      requireLeases(client);
      const inspected = await inspectEnvironment(client, environmentId);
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

/** Resets a quarantined daemon attempt-lease for `environmentId`, if present. With `runId`, only that run's. */
async function resetQuarantinedLease(
  root: string,
  environmentId: string,
  limit?: Limit,
  runId?: string,
): Promise<boolean> {
  return await withDaemon(
    root,
    async (client) => {
      if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
        return false;
      }
      const inspected = await inspectEnvironment(client, environmentId);
      if (!(inspected.ok && Array.isArray(inspected.value.environments))) {
        return false;
      }
      const held = inspected.value.environments.find(
        (entry): entry is JsonObject & LeaseFenceRecord =>
          isJsonObjectValue(entry) &&
          validBinding(entry) &&
          entry.environmentId === environmentId &&
          entry.state === "quarantined" &&
          (runId === undefined || entry.runId === runId),
      );
      if (held === undefined) {
        return false;
      }
      const resetReply = await client.call(ATTEMPT_LEASES_VERB, {
        args: { action: "reset", ...fenceOf(held) },
        read: readAttemptLeaseReply,
      });
      if (!resetReply.ok) {
        throw new Error(
          `Daemon refused attempt-lease reset for ${environmentId}: ${resetReply.error.reason}`,
        );
      }
      return true;
    },
    limit,
  );
}

export { assertEnvironmentAvailable, resetQuarantinedLease };
