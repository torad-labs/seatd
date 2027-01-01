import type { ServiceCapability } from "@seatd/program/capabilities";
import { MANAGED_UNKNOWN_LAUNCH, type ManagedReply } from "@seatd/protocol/managed-pipes";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { inspectEndpoint, type Spec } from "./endpoint.adapter.ts";
import { retireEndpoint } from "./endpoint-settled.adapter.ts";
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

const TERMINAL_PROVIDER_STATUSES = new Set(["settled", "failed", "exited", "retiring"]);

type ReadyCheck =
  | { readonly kind: "ready"; readonly saved: Saved }
  | { readonly kind: "dead"; readonly row: ManagedReply<"inspect"> };

async function resolveReadyProvider(
  ctx: Context,
  cap: ServiceCapability,
  options: {
    readonly saved: NonNullable<Saved>;
    readonly row: ManagedReply<"inspect">;
    readonly spec: Spec;
    readonly digest: string;
    readonly acquiring?: string;
    readonly limit: { readonly deadline: number; readonly signal: AbortSignal };
  },
): Promise<ReadyCheck> {
  const { saved, row, spec, digest, acquiring, limit } = options;
  const { endpoint } = cap;
  if (endpoint === undefined) {
    return { kind: "ready", saved: undefined };
  }
  if (saved.endpointDigest !== undefined && saved.endpointDigest !== digest) {
    if (!ctx.servicePool.hasActiveOther(cap.id, acquiring)) {
      verifyOwnership(row, saved, cap.id);
      const template = { ...endpoint.template, id: row.declaration };
      await retireEndpoint(ctx.root, { ...spec, endpoint: { ...endpoint, template } }, ctx.signal);
      checkTime(limit);
      ctx.rows.deleteServiceEndpoint(cap.id);
      return { kind: "ready", saved: undefined };
    }
    if (acquiring === undefined && ctx.servicePool.canDrainToRevision(cap.id, cap)) {
      return { kind: "ready", saved };
    }
    throw new Error(`Shared service ${cap.id} has a different admission policy`);
  }
  const current = await inspectEndpoint(ctx.root, spec, saved.live, limit);
  if (TERMINAL_PROVIDER_STATUSES.has(current.status)) {
    return { kind: "dead", row: current };
  }
  if (current.status !== "ready" || !current.binding) {
    throw new Error(`Shared service ${cap.id} changed during admission`);
  }
  return { kind: "ready", saved };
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
    let row = await command(root, { op: "inspect", launchKey: saved.key }, limit);
    if (row.status === "ready") {
      const resolved = await resolveReadyProvider(ctx, cap, {
        saved,
        row,
        spec,
        digest: options.digest,
        ...(options.acquiring !== undefined && { acquiring: options.acquiring }),
        limit,
      });
      if (resolved.kind === "ready") {
        return resolved.saved;
      }
      ({ row } = resolved);
    }
    if (!TERMINAL_PROVIDER_STATUSES.has(row.status)) {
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
