import type { ServiceCapability } from "@seatd/program/capabilities";
import { MANAGED_UNKNOWN_LAUNCH, type ManagedReply } from "@seatd/protocol/managed-pipes";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { inspectEndpoint, retireEndpoint, type Spec } from "./endpoint.adapter.ts";
import { checkTime } from "./endpoint-wait.adapter.ts";
import { command, DaemonRefusal } from "./managed.adapter.ts";
import type { ServicePool } from "./service-pool.service.ts";

interface Context {
  root: string;
  rows: Endpoints;
  servicePool: ServicePool;
  signal: AbortSignal;
}

type Saved = ReturnType<Endpoints["readServiceEndpoint"]>;

function verifyOwnership(row: ManagedReply<"inspect">, saved: NonNullable<Saved>, id: string): void {
  if (
    row.seat !== saved.live.seat ||
    row.launchKey !== saved.key ||
    row.source !== saved.live.source ||
    row.session !== `service:${id}:${row.declaration}` ||
    (row.assignment && row.assignment.attempt !== saved.live.attempt)
  ) {
    throw new Error("Shared service ownership changed");
  }
}

/** Only terminal evidence releases the provider. Failed handshakes, changes of
 * identity or temporary loss of registration are not proof of death. */
async function availableProvider(
  ctx: Context,
  cap: ServiceCapability,
  options: { deadline: number; digest: string; acquiring?: string },
): Promise<Saved> {
  const saved = ctx.rows.readServiceEndpoint(cap.id);
  if (!(saved && cap.endpoint)) {
    return;
  }
  const { root, signal } = ctx;
  const { deadline } = options;
  const limit = { deadline, signal };
  const spec: Spec = { run: `service:${cap.id}`, key: saved.key, deadline, endpoint: cap.endpoint };
  try {
    const row = await command(root, { op: "inspect", launchKey: saved.key }, limit);
    if (row.status === "ready") {
      if (saved.endpointDigest !== undefined && saved.endpointDigest !== options.digest) {
        throw new Error(`Shared service ${cap.id} has a different admission policy`);
      }
      const current = await inspectEndpoint(root, spec, saved.live, limit);
      if (current.status !== "ready" || !current.binding) {
        throw new Error(`Shared service ${cap.id} changed during admission`);
      }
      return saved;
    }
    if (!["settled", "failed", "exited", "retiring"].includes(row.status)) {
      throw new Error(`Shared service ${cap.id} is not ready: ${row.status}`);
    }
    verifyOwnership(row, saved, cap.id);
    if (row.status !== "settled") {
      const template = { ...cap.endpoint.template, id: row.declaration };
      await retireEndpoint(root, { ...spec, endpoint: { ...cap.endpoint, template } }, signal);
    }
  } catch (error) {
    if (!(error instanceof DaemonRefusal) || error.message !== MANAGED_UNKNOWN_LAUNCH) {
      throw error;
    }
  }
  checkTime(limit);
  // A new reservation has not dispatched yet; never carry an earlier
  // operation or its active ticket over to a replacement process.
  ctx.servicePool.retireGeneration(cap.id, cap.capacity, options.acquiring);
  ctx.rows.deleteServiceEndpoint(cap.id);
}

export { availableProvider };
