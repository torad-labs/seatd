import type { Capability, EndpointCapability } from "@seatd/workflow/capabilities";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import {
  capLaunchKey,
  deterministicUuidV4,
  projectContractReceipt,
  resolveCapabilityAction,
  startupOrder,
} from "./cluster-order.policy.ts";
import { endpointChecker, openEndpoint, type Spec } from "./endpoint.adapter.ts";
import { isolateChecker } from "./isolate-endpoint.adapter.ts";
import { acquireExclusiveLease } from "./lease-fence.adapter.ts";
import type { CapabilityLive, IsolateLive, LeaseFenceRecord, Lifetime, Live } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import type { ServicePool } from "./service-pool.service.ts";
import { openTerminalEndpoint, terminalChecker } from "./terminal-endpoint.adapter.ts";

const SEAT_LENGTH = 16;
const MIN_LEASE_TTL_MS = 1000;

interface ClusterRuntimeContext {
  readonly root: string;
  readonly rows: Endpoints;
  readonly broker: Broker;
  readonly servicePool: ServicePool;
  readonly signal: AbortSignal;
}

function endpointSpecFor(row: Lifetime, cap: EndpointCapability): Spec {
  return {
    run: row.run,
    key: capLaunchKey(row.key, cap.id),
    endpoint: cap.endpoint,
    deadline: row.started + row.plan.objective.timeoutMs,
  };
}

function primaryBindingOf(row: Lifetime, capLives: Readonly<Record<string, CapabilityLive>>): Live {
  const firstPipe = Object.values(capLives).find(
    (entry): entry is Live & { readonly kind: "pipe-tool" | "pipe-agent" | "transform-wasm" } =>
      entry.kind === "pipe-tool" || entry.kind === "pipe-agent" || entry.kind === "transform-wasm",
  );
  if (firstPipe !== undefined) {
    return {
      binding: firstPipe.binding,
      source: firstPipe.source,
      child: firstPipe.child,
      attempt: firstPipe.attempt,
      episode: firstPipe.episode,
      seat: firstPipe.seat,
    };
  }
  const [first] = Object.values(capLives);
  const binding: Binding = first?.binding ?? {
    launch: row.key,
    realm: { run: row.run, id: "cluster", revision: 1 },
    child: "cluster",
    generation: 1,
  };
  return {
    binding,
    source: `cluster:${row.run}`,
    child: 1,
    attempt: 1,
    episode: "seat_1",
    seat: row.key.slice(0, SEAT_LENGTH),
  };
}

async function acquireLeaseIfExclusive(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly cap: EndpointCapability; readonly seat: string; readonly deadline: number },
): Promise<LeaseFenceRecord | undefined> {
  if (options.cap.mode !== "exclusive") {
    return undefined;
  }
  const existing = row.leaseBindings?.[options.cap.id];
  if (existing !== undefined) {
    return existing;
  }
  const { id, endpoint } = options.cap;
  const environmentId = deterministicUuidV4([id, endpoint.template.cwd, endpoint.template.id]);
  return await acquireExclusiveLease(ctx.root, {
    seat: options.seat,
    runId: deterministicUuidV4(["run", row.run]),
    episodeId: deterministicUuidV4(["episode", row.run, id]),
    environmentId,
    ttlMs: Math.max(MIN_LEASE_TTL_MS, options.deadline - Date.now()),
    limit: { deadline: options.deadline, signal: ctx.signal },
  });
}

async function openEndpointCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: EndpointCapability,
  deadline: number,
): Promise<{ readonly live: CapabilityLive; readonly lease?: LeaseFenceRecord }> {
  const existing = row.capLives?.[cap.id];
  if (cap.kind === "terminal") {
    let existingTerm: Extract<CapabilityLive, { kind: "terminal" }> | undefined;
    if (existing?.kind === "terminal") {
      existingTerm = existing;
    }
    const live = await openTerminalEndpoint(
      ctx.root,
      { run: row.run, capId: cap.id, key: row.key, endpoint: cap.endpoint, deadline },
      { signal: ctx.signal, ...(existingTerm !== undefined && { existing: existingTerm }) },
    );
    const lease = await acquireLeaseIfExclusive(ctx, row, { cap, seat: live.seat, deadline });
    return { live, ...(lease !== undefined && { lease }) };
  }
  if (cap.endpoint.confinement?.provider === "isolate") {
    const launchKey = capLaunchKey(row.key, cap.id);
    const epoch = row.activeEpoch ?? 1;
    const live: IsolateLive = {
      kind: "isolate",
      launchKey,
      profile: cap.endpoint.confinement.profile,
      epoch,
      binding: {
        launch: launchKey,
        realm: { run: row.run, id: cap.id, revision: 1 },
        child: cap.id,
        generation: epoch,
      },
    };
    return { live };
  }
  if (
    existing !== undefined &&
    (existing.kind === "pipe-tool" || existing.kind === "pipe-agent" || existing.kind === "transform-wasm")
  ) {
    return { live: existing };
  }
  const opened = await openEndpoint(ctx.root, endpointSpecFor(row, cap), ctx.signal);
  const live: CapabilityLive = { ...opened, kind: cap.kind };
  const lease = await acquireLeaseIfExclusive(ctx, row, { cap, seat: opened.seat, deadline });
  return { live, ...(lease !== undefined && { lease }) };
}

async function openOneCapability(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: Capability,
): Promise<{ readonly live: CapabilityLive; readonly lease?: LeaseFenceRecord }> {
  const deadline = row.started + row.plan.objective.timeoutMs;
  if (cap.kind === "service") {
    const live = await ctx.servicePool.acquire(row.run, cap, { signal: ctx.signal, deadline });
    return { live };
  }
  if (cap.kind === "daemon-stream") {
    const saved = ctx.rows.readStreamCursor(row.run, cap.id);
    return {
      live: {
        kind: "daemon-stream",
        source: cap.source,
        cursor: saved?.cursor ?? 0,
        ...(saved?.watch !== undefined && { watch: saved.watch }),
        binding: {
          launch: capLaunchKey(row.key, cap.id),
          realm: { run: row.run, id: cap.id, revision: 1 },
          child: cap.id,
          generation: 1,
        },
      },
    };
  }
  return await openEndpointCap(ctx, row, cap, deadline);
}

/** Opens all capabilities in `dependsOn` startup order and binds the run into the journal. */
async function openClusterCapabilities(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
): Promise<{
  readonly primary: Live;
  readonly capLives: Readonly<Record<string, CapabilityLive>>;
  readonly leaseBindings: Readonly<Record<string, LeaseFenceRecord>>;
}> {
  const ordered = startupOrder(row.plan.caps ?? []);
  const capLives: Record<string, CapabilityLive> = { ...(row.capLives ?? {}) };
  const leaseBindings: Record<string, LeaseFenceRecord> = { ...(row.leaseBindings ?? {}) };

  async function openNext(index: number): Promise<void> {
    const cap = ordered[index];
    if (cap === undefined) {
      return;
    }
    ctx.signal.throwIfAborted();
    const opened = await openOneCapability(ctx, { ...row, capLives, leaseBindings }, cap);
    capLives[cap.id] = opened.live;
    if (opened.lease !== undefined) {
      leaseBindings[cap.id] = opened.lease;
    }
    ctx.rows.save({
      ...row,
      capLives: { ...capLives },
      ...(Object.keys(leaseBindings).length > 0 && { leaseBindings: { ...leaseBindings } }),
    });
    return await openNext(index + 1);
  }

  await openNext(0);
  return { primary: primaryBindingOf(row, capLives), capLives, leaseBindings };
}

async function checkerForCapability(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: Capability,
  capLive: CapabilityLive,
): Promise<Checker> {
  const deadline = row.started + row.plan.objective.timeoutMs;
  if (cap.kind === "service" && capLive.kind === "service") {
    return ctx.servicePool.checkerFor(cap, capLive, { run: row.run, signal: ctx.signal });
  }
  if (cap.kind === "terminal" && capLive.kind === "terminal") {
    return terminalChecker(
      ctx.root,
      { run: row.run, capId: cap.id, key: row.key, endpoint: cap.endpoint, deadline },
      { live: capLive, signal: ctx.signal },
    );
  }
  if (cap.kind !== "service" && cap.kind !== "daemon-stream" && capLive.kind === "isolate") {
    return isolateChecker({
      root: ctx.root,
      broker: ctx.broker,
      endpoint: cap.endpoint,
      live: capLive,
      deadline,
      signal: ctx.signal,
    });
  }
  if (
    cap.kind !== "service" &&
    cap.kind !== "daemon-stream" &&
    (capLive.kind === "pipe-tool" || capLive.kind === "pipe-agent" || capLive.kind === "transform-wasm")
  ) {
    return await endpointChecker(ctx.root, endpointSpecFor(row, cap), capLive, ctx.signal);
  }
  throw new Error(`Capability ${cap.id} (${cap.kind}) cannot execute actions`);
}

function clusterChecker(ctx: ClusterRuntimeContext, row: Lifetime, primary: Live): Checker {
  const caps = row.plan.caps ?? [];
  const capLives = row.capLives ?? {};
  const cache = new Map<string, Checker>();

  async function resolveDriver(
    request: Request,
  ): Promise<{ readonly checker: Checker; readonly binding: Binding }> {
    const routed = resolveCapabilityAction(caps, request.action);
    if (routed === undefined) {
      throw new Error(`No capability owns action ${request.action}`);
    }
    const capLive = capLives[routed.capability.id];
    if (capLive === undefined) {
      throw new Error(`Capability ${routed.capability.id} is not open`);
    }
    let checker = cache.get(routed.capability.id);
    if (checker === undefined) {
      checker = await checkerForCapability(ctx, row, routed.capability, capLive);
      cache.set(routed.capability.id, checker);
    }
    return { checker, binding: capLive.binding };
  }

  return {
    current(): Binding | undefined {
      if (ctx.signal.aborted) {
        return undefined;
      }
      return primary.binding;
    },
    async send(request: Request): Promise<Receipt | undefined> {
      const { checker, binding } = await resolveDriver(request);
      const reply = await checker.send({ ...request, binding });
      if (reply === undefined) {
        return undefined;
      }
      return projectContractReceipt(row, request, reply);
    },
    async lookup(request: Request): Promise<Receipt | undefined> {
      const { checker, binding } = await resolveDriver(request);
      const reply = await checker.lookup({ ...request, binding });
      if (reply === undefined) {
        return undefined;
      }
      return projectContractReceipt(row, request, reply);
    },
  };
}

export type { ClusterRuntimeContext };
export { clusterChecker, openClusterCapabilities };
