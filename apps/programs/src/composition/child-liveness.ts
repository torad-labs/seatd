import { type Capability, isDirectIsolateEndpoint } from "@seatd/program/capabilities";
import { messageOf } from "@seatd/protocol/thrown-error";
import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Links } from "../adapters/sqlite/links.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { capLaunchKey, resolveCapabilityAction } from "../run/cluster-order.policy.ts";
import { withDaemon } from "../run/daemon-connection.adapter.ts";
import type { Limit } from "../run/endpoint-wait.adapter.ts";
import { hasActiveIsolateTurn } from "../run/isolate-endpoint.adapter.ts";
import type { CapabilityLive, TerminalLive } from "../run/lifetime.types.ts";
import { command } from "../run/managed.adapter.ts";
import { continuationLinkFor } from "./attachment-selection.ts";
import { callerTurn } from "./managed-caller.ts";
import type { Controller } from "./run-host.types.ts";

const LIVENESS_PROBE_MS = 2000;
const DAEMON_UNAVAILABLE = "daemon connection unavailable";

interface ChildLivenessContext {
  readonly root?: string;
  readonly store?: WorkflowStore;
  readonly links: Links;
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  readonly managed?: Pick<Controller, "isActive">;
  readonly signal: AbortSignal;
}

async function isManagedLaunchReady(
  root: string,
  launchKey: string,
  options: { readonly expectedEpisode: string; readonly limit: Limit },
): Promise<boolean> {
  const inspected = await command(root, { op: "inspect", launchKey }, options.limit);
  return inspected.status === "ready" && inspected.episode === options.expectedEpisode;
}

async function isTerminalEpisodeLive(root: string, capLive: TerminalLive, limit: Limit): Promise<boolean> {
  return await withDaemon(
    root,
    async (client) => {
      const alive = await client.alive(capLive.seat);
      if (!(alive.ok && alive.value.isAlive)) {
        return false;
      }
      const current = await client.result({ seat: capLive.seat });
      return current.ok && current.value.state === "running" && current.value.episode === capLive.episode;
    },
    limit,
  );
}

function isSubprogramTurnLive(ctx: ChildLivenessContext, row: Lifetime, operation: string): boolean {
  if (ctx.managed?.isActive(row.run) === true) {
    return true;
  }
  if (ctx.store === undefined) {
    return false;
  }
  return new SpawnedLoopStore(ctx.store)
    .childrenOf([row.run])
    .some((record) => record.operation === operation && record.state === "running");
}

async function isClusterCapabilityLive(
  ctx: ChildLivenessContext,
  row: Lifetime,
  options: {
    readonly capability: Capability;
    readonly capLive: CapabilityLive;
    readonly operation: string;
    readonly limit: Limit;
  },
): Promise<boolean> {
  const { capability, capLive, operation, limit } = options;
  switch (capLive.kind) {
    case "isolate": {
      return (
        ctx.managed?.isActive(row.run) === true || hasActiveIsolateTurn(capLive.launchKey, capLive.epoch)
      );
    }
    case "subprogram":
      return isSubprogramTurnLive(ctx, row, operation);
    case "daemon-stream":
      return ctx.managed?.isActive(row.run) === true;
    case "pipe-tool":
    case "pipe-agent":
    case "transform-wasm": {
      if (ctx.root === undefined) {
        return false;
      }
      const launchKey = capLaunchKey(row.key, capability.id);
      return await isManagedLaunchReady(ctx.root, launchKey, {
        expectedEpisode: capLive.episode,
        limit,
      });
    }
    case "service": {
      if (ctx.root === undefined) {
        return false;
      }
      let providerId = capability.id;
      if (capability.kind === "service" && capability.serviceId !== undefined) {
        providerId = capability.serviceId;
      }
      const provider = ctx.rows.readServiceEndpoint(providerId);
      if (provider === undefined) {
        return false;
      }
      return await isManagedLaunchReady(ctx.root, provider.key, {
        expectedEpisode: provider.live.episode,
        limit,
      });
    }
    case "terminal":
      if (ctx.root === undefined) {
        return false;
      }
      return await isTerminalEpisodeLive(ctx.root, capLive, limit);
    default:
      return false;
  }
}

async function probeActiveChildTarget(
  ctx: ChildLivenessContext,
  row: Lifetime,
  options: { readonly action: string; readonly operation: string; readonly deadline: number },
): Promise<boolean> {
  const limit: Limit = {
    deadline: Math.min(options.deadline, Date.now() + LIVENESS_PROBE_MS),
    signal: ctx.signal,
  };
  try {
    const caps = row.plan.caps ?? [];
    if (caps.length === 0) {
      if (row.plan.endpoint === undefined) {
        return false;
      }
      if (isDirectIsolateEndpoint(row.plan.endpoint)) {
        return ctx.managed?.isActive(row.run) === true || hasActiveIsolateTurn(row.key, row.activeEpoch ?? 1);
      }
      if (row.live === undefined || ctx.root === undefined) {
        return false;
      }
      return await isManagedLaunchReady(ctx.root, row.key, {
        expectedEpisode: row.live.episode,
        limit,
      });
    }
    const routed = resolveCapabilityAction(caps, options.action);
    if (routed === undefined) {
      return false;
    }
    const capLive = row.capLives?.[routed.capability.id];
    if (capLive === undefined) {
      return false;
    }
    return await isClusterCapabilityLive(ctx, row, {
      capability: routed.capability,
      capLive,
      operation: options.operation,
      limit,
    });
  } catch (probeError) {
    ctx.signal.throwIfAborted();
    return messageOf(probeError).includes(DAEMON_UNAVAILABLE);
  }
}

async function isInFlightChildStillLive(
  ctx: ChildLivenessContext,
  child: string,
  options: { readonly deadline: number },
): Promise<boolean> {
  if (Date.now() >= options.deadline) {
    return false;
  }
  const row = ctx.rows.read(child);
  if (
    row?.live === undefined ||
    row.settled === true ||
    row.cancelled === true ||
    row.fault !== undefined ||
    row.isRetired !== undefined ||
    row.isRetiring === true
  ) {
    return false;
  }
  const { cut } = ctx.journal.read(child);
  if (cut.phase !== "sent" || cut.request === undefined) {
    return false;
  }
  if (cut.request.attachment !== undefined) {
    return continuationLinkFor(ctx.links, cut.request) !== undefined;
  }
  if (callerTurn(row.plan, cut)) {
    return true;
  }
  return await probeActiveChildTarget(ctx, row, {
    action: cut.request.action,
    operation: cut.request.operation,
    deadline: options.deadline,
  });
}

export type { ChildLivenessContext };
export { isInFlightChildStillLive };
