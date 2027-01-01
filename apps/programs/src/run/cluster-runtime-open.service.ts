import {
  type Capability,
  type EndpointCapability,
  isDirectIsolateEndpoint,
  SUBPROGRAM_ADAPTER,
} from "@seatd/program/capabilities";
import { ensureDirectory } from "../adapters/host-files/confined-path.adapter.ts";
import {
  capBinding,
  capLaunchKey,
  deterministicUuidV4,
  isolateLiveOf,
  subprogramLiveOf,
} from "./cluster-order.policy.ts";
import {
  acquireLeaseIfExclusive,
  type ClusterRuntimeContext,
  openServiceCap,
  openTerminalWithLease,
} from "./cluster-service.service.ts";
import { openEndpoint } from "./endpoint.adapter.ts";
import { retireEndpoint } from "./endpoint-settled.adapter.ts";
import { assertEnvironmentAvailable } from "./lease-reset.adapter.ts";
import type { CapabilityLive, LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";
import { endpointSpecFor, resolveCapWorkspace } from "./workspace-target.service.ts";

async function openEndpointCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly cap: EndpointCapability; readonly deadline: number },
): Promise<{ readonly live: CapabilityLive; readonly lease?: LeaseFenceRecord }> {
  const { cap, deadline } = options;
  if (cap.endpoint.catalog.adapter === SUBPROGRAM_ADAPTER) {
    return { live: subprogramLiveOf(row, cap) };
  }
  const existing = row.capLives?.[cap.id];
  const workspace = resolveCapWorkspace(cap, row.run);
  if (workspace.isIsolated) {
    ensureDirectory(workspace.workspacePath);
  }
  if (cap.mode === "exclusive") {
    ctx.rows.acquireWorkspaceLock(workspace.environmentId, workspace.workspacePath, row.run, cap.id);
  }
  try {
    if (cap.mode === "exclusive") {
      await assertEnvironmentAvailable(ctx.root, workspace.environmentId, {
        runId: deterministicUuidV4(["run", row.run]),
        episodeId: deterministicUuidV4(["episode", row.run, cap.id]),
        limit: { deadline, signal: ctx.signal },
      });
    }
    if (cap.kind === "terminal") {
      return await openTerminalWithLease(ctx, row, cap, deadline);
    }
    if (isDirectIsolateEndpoint(cap.endpoint)) {
      return { live: isolateLiveOf(row, cap, cap.endpoint.confinement.profile) };
    }
    if (
      existing !== undefined &&
      (existing.kind === "pipe-tool" || existing.kind === "pipe-agent" || existing.kind === "transform-wasm")
    ) {
      const lease = await acquireLeaseIfExclusive(ctx, row, { cap, seat: existing.seat, deadline });
      return { live: existing, ...(lease !== undefined && { lease }) };
    }
    const spec = endpointSpecFor(row, cap);
    const opened = await openEndpoint(ctx.root, spec, ctx.signal);
    const live: CapabilityLive = { ...opened, kind: cap.kind };
    try {
      const lease = await acquireLeaseIfExclusive(ctx, row, { cap, seat: opened.seat, deadline });
      return { live, ...(lease !== undefined && { lease }) };
    } catch (error) {
      await retireEndpoint(ctx.root, spec, ctx.signal).catch((retireError: unknown) => {
        throw new AggregateError([error, retireError], "Failed to acquire lease and roll back endpoint");
      });
      throw error;
    }
  } catch (error) {
    if (cap.mode === "exclusive") {
      const isCleanRollback = !(error instanceof AggregateError);
      ctx.rows.releaseWorkspaceLock(workspace.environmentId, row.run, isCleanRollback);
    }
    throw error;
  }
}

async function openOneCapability(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly cap: Capability },
): Promise<{ readonly live: CapabilityLive; readonly lease?: LeaseFenceRecord }> {
  const { cap } = options;
  const deadline = row.started + row.plan.objective.timeoutMs;
  if (cap.kind === "service") {
    return await openServiceCap(ctx, row, cap, { deadline });
  }
  if (cap.kind === "daemon-stream") {
    const saved = ctx.rows.readStreamCursor(row.run, cap.id);
    return {
      live: {
        kind: "daemon-stream",
        source: cap.source,
        cursor: saved?.cursor ?? 0,
        ...(saved?.watch !== undefined && { watch: saved.watch }),
        binding: capBinding(row.run, cap.id, capLaunchKey(row.key, cap.id)),
      },
    };
  }
  return await openEndpointCap(ctx, row, { cap, deadline });
}

export { openOneCapability };
