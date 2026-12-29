import { ATTEMPT_LEASES_VERB, readAttemptLeaseReply } from "@seatd/protocol/attempt-leases";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { buildDirectDeferredPlanFile, waitForDeferredSettlingStatus } from "./_late-cleanup-direct.ts";
import { finished, type Snapshot, snapshot } from "./_program-session.ts";

const TAKEN_TTL_MS = 10_000;
const TAKER_SEAT = "taker";

interface LeaseVerdict {
  readonly cut: Snapshot["cut"];
  readonly isRetired: boolean | undefined;
  readonly fault: string | undefined;
  /** The fence the run's own lease had. */
  readonly fence: number;
  /** The tool's environment as the daemon holds it at the end. */
  readonly environment: JsonValue | undefined;
}

async function leaseCall(daemon: PlainDaemon, args: JsonObject): Promise<JsonObject> {
  const reply = await daemon.host.call(ATTEMPT_LEASES_VERB, { args, read: readAttemptLeaseReply });
  if (!reply.ok) {
    throw new Error(`the daemon refused ${JSON.stringify(args)}: ${reply.error.reason}`);
  }
  return reply.value;
}

/**
 * A run's tool will not exit, so its cleanup is being retried. Meanwhile its lease is reset, as a
 * first try does whose answer came too late, and with `taken` another run's seat then reserves the
 * environment. Only after that may the tool exit, so the retry's release always comes last.
 */
async function retireAfterLeaseChange(daemon: PlainDaemon, change: "reset" | "taken"): Promise<LeaseVerdict> {
  const { home } = daemon.place;
  const gateFile = `${home}/allow-direct-exit`;
  const planPath = await buildDirectDeferredPlanFile(home, gateFile);
  const runId = `lease-${change}`;
  const running = Promise.allSettled([
    daemon.host.programs.run({ id: runId, plan: await Bun.file(planPath).json(), subject: "lease-subject" }),
  ]);
  await waitForDeferredSettlingStatus(daemon, runId);
  const { endpoint } = await snapshot(daemon, runId);
  const held = endpoint.leaseBindings?.tool;
  if (!held) {
    throw new Error("Missing the tool's lease");
  }
  await leaseCall(daemon, { action: "reset", ...held });
  if (change === "taken") {
    const taker = await daemon.host.spawn({ seat: TAKER_SEAT, provider: "sh" });
    if (!taker.ok) {
      throw new Error(`the daemon refused the other run's seat: ${taker.error.reason}`);
    }
    await leaseCall(daemon, {
      action: "reserve",
      seat: TAKER_SEAT,
      runId: crypto.randomUUID(),
      episodeId: crypto.randomUUID(),
      environmentId: held.environmentId,
      ttlMs: TAKEN_TTL_MS,
    });
  }
  await Bun.write(gateFile, "exit");
  await running;
  const snap = await finished(daemon, runId);
  const { environments } = await leaseCall(daemon, { action: "inspect", environmentId: held.environmentId });
  let environment: JsonValue | undefined;
  if (Array.isArray(environments)) {
    [environment] = environments;
  }
  return {
    cut: snap.cut,
    isRetired: snap.endpoint.isRetired,
    fault: snap.endpoint.fault,
    fence: held.fence,
    environment,
  };
}

export { retireAfterLeaseChange };
