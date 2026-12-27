import { ATTEMPT_LEASES_VERB, readAttemptLeaseReply } from "@seatd/protocol/attempt-leases";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, connectRaw, refusalOf, unwrap } from "./_harness.ts";

interface Grant {
  readonly environmentId: string;
  readonly generation: string;
  readonly leaseId: string;
  readonly fence: number;
}

export const cleanups = createCleanups();
export const SEAT = "demo";
export const EPISODE = "00000000-0000-4000-8000-000000000002";
export const ENVIRONMENT = "00000000-0000-4000-8000-000000000003";
export const OTHER = "00000000-0000-4000-8000-000000000004";
export const RUN = "00000000-0000-4000-8000-000000000001";
export const RESERVE = {
  action: "reserve",
  seat: SEAT,
  episodeId: EPISODE,
  runId: RUN,
  environmentId: ENVIRONMENT,
  ttlMs: 60_000,
} as const;
export const EVENTS = { action: "events", episodeId: EPISODE } as const;
export const CLOSE = { action: "close", episodeId: EPISODE } as const;

export async function call(daemon: BootedDaemon, args: JsonObject): Promise<JsonObject> {
  return unwrap(await daemon.host.call(ATTEMPT_LEASES_VERB, { args, read: readAttemptLeaseReply }));
}

export async function refused(daemon: BootedDaemon, args: JsonObject): Promise<string> {
  return refusalOf(await daemon.host.call(ATTEMPT_LEASES_VERB, { args, read: readAttemptLeaseReply })).error;
}

export async function wire(
  daemon: BootedDaemon,
  token = daemon.hostToken,
): Promise<(args: JsonObject) => Promise<JsonObject>> {
  const raw = await connectRaw(daemon.root.config.socketPath, token);
  cleanups.add(() => raw.close());
  return (args: JsonObject) => {
    raw.send({ verb: ATTEMPT_LEASES_VERB, args });
    return raw.next();
  };
}

export function binding(reply: JsonObject): Grant {
  const row = reply.lease;
  if (
    row === undefined ||
    !isJsonObjectValue(row) ||
    typeof row.leaseId !== "string" ||
    typeof row.environmentId !== "string" ||
    typeof row.generation !== "string" ||
    typeof row.fence !== "number"
  ) {
    throw new Error("expected lease binding");
  }
  return {
    leaseId: row.leaseId,
    environmentId: row.environmentId,
    generation: row.generation,
    fence: row.fence,
  };
}

export async function start(daemon: BootedDaemon): Promise<Grant> {
  unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  return binding(await call(daemon, RESERVE));
}
