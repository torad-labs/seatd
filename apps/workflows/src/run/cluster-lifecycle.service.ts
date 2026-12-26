import type { Capability, EndpointCapability } from "@seatd/workflow/capabilities";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import { capLaunchKey, resolveCapabilityAction, teardownOrder } from "./cluster-order.policy.ts";
import { type ClusterRuntimeContext, clusterChecker } from "./cluster-runtime.service.ts";
import { retireEndpoint, type Spec } from "./endpoint.adapter.ts";
import { revokeIsolateScope } from "./isolate-endpoint.adapter.ts";
import { releaseExclusiveLease } from "./lease-fence.adapter.ts";
import type { CapabilityLive, Lifetime, Live } from "./lifetime.types.ts";
import type { Cut, Journal } from "./reactions.policy.ts";
import type { FinalizerRecord } from "./reactions.types.ts";
import { observeDaemonStream } from "./stream-observer.adapter.ts";
import { retireTerminalEndpoint } from "./terminal-endpoint.adapter.ts";
import { digest } from "./values.policy.ts";

function endpointSpecFor(row: Lifetime, cap: EndpointCapability): Spec {
  return {
    run: row.run,
    key: capLaunchKey(row.key, cap.id),
    endpoint: cap.endpoint,
    deadline: row.started + row.plan.objective.timeoutMs,
  };
}

/** Drains `cut.finalizers` in strict LIFO order, executing each cleanup action on its owning capability. */
async function drainClusterFinalizers(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly journal: Journal; readonly primary: Live },
): Promise<void> {
  const { journal, primary } = options;
  const checker = clusterChecker(ctx, row, primary);

  async function drainTop(): Promise<void> {
    const { revision, cut } = journal.read(row.run);
    const draining = (cut.finalizers ?? []).filter((entry: FinalizerRecord) => entry.status === "draining");
    const top = draining.at(-1);
    if (top === undefined) {
      return;
    }
    let actionName = top.action;
    if (top.cap !== undefined && !top.action.startsWith(`${top.cap}.`)) {
      actionName = `${top.cap}.${top.action}`;
    }
    const routed = resolveCapabilityAction(row.plan.caps ?? [], actionName);
    if (routed !== undefined) {
      const payload = JSON.stringify({
        subject: row.subject,
        ...(top.arguments !== undefined && { arguments: top.arguments }),
      });
      await checker.send({
        run: row.run,
        operation: JSON.stringify(["onExit", top.id, top.epoch]),
        binding: primary.binding,
        action: actionName,
        payload,
        fingerprint: digest([payload]),
        inputVersion: 1,
        family: top.action,
      });
    }
    journal.commit(row.run, revision, { input: { kind: "drainFinalizer", id: top.id }, at: Date.now() });
    return await drainTop();
  }

  await drainTop();
}

async function pollClusterStreams(ctx: ClusterRuntimeContext, row: Lifetime): Promise<void> {
  const deadline = row.started + row.plan.objective.timeoutMs;
  const streams = (row.plan.caps ?? []).filter((cap) => cap.kind === "daemon-stream");
  await Promise.all(
    streams.map((cap) =>
      observeDaemonStream(ctx.root, {
        run: row.run,
        capability: cap,
        store: ctx.rows,
        limit: { deadline, signal: ctx.signal },
      }),
    ),
  );
}

async function retireOneCapability(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly cap: Capability; readonly isClean: boolean },
): Promise<void> {
  const { cap, isClean } = options;
  const capLive = row.capLives?.[cap.id];
  const lease = row.leaseBindings?.[cap.id];
  if (cap.kind === "service") {
    ctx.servicePool.release(cap.id, row.run, cap.capacity);
    return;
  }
  if (cap.kind === "daemon-stream") {
    return;
  }
  if (cap.endpoint.confinement?.provider === "isolate") {
    const scopeKey = capLaunchKey(row.key, cap.id);
    revokeIsolateScope(scopeKey, ctx.broker);
    ctx.broker.revokeGrant(scopeKey);
    return;
  }
  if (cap.endpoint.confinement?.provider === "wasm-v1") {
    ctx.broker.revoke(capLaunchKey(row.key, cap.id));
  }
  const leaseLimit = { deadline: Date.now() + cap.endpoint.cleanupMs, signal: ctx.signal };
  if (lease !== undefined) {
    await releaseExclusiveLease(ctx.root, lease, {
      shouldReset: false,
      isClean,
      limit: leaseLimit,
    });
  }
  let retireFailure: unknown;
  try {
    if (cap.kind === "terminal") {
      if (capLive?.kind === "terminal") {
        await retireTerminalEndpoint(ctx.root, capLive, {
          cleanupMs: cap.endpoint.cleanupMs,
          signal: ctx.signal,
        });
      }
    } else {
      await retireEndpoint(ctx.root, endpointSpecFor(row, cap), ctx.signal);
    }
  } catch (error) {
    retireFailure = error;
  }
  if (lease !== undefined && isClean && retireFailure === undefined) {
    await releaseExclusiveLease(ctx.root, lease, {
      shouldReset: true,
      isClean: true,
      limit: leaseLimit,
    });
  }
  if (retireFailure !== undefined) {
    throw retireFailure;
  }
}

/** Retires all capabilities in reverse-dependency `drainOrder` (dependents before providers). */
async function retireClusterCapabilities(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly isClean: boolean },
): Promise<readonly string[]> {
  const ordered = teardownOrder(row.plan.caps ?? [], row.plan.clusters);
  const retiredOrder: string[] = [];
  let firstError: unknown;

  async function retireNext(index: number): Promise<void> {
    const cap = ordered[index];
    if (cap === undefined) {
      return;
    }
    try {
      await retireOneCapability(ctx, row, { cap, isClean: options.isClean });
    } catch (error) {
      firstError ??= error;
    }
    retiredOrder.push(cap.id);
    return await retireNext(index + 1);
  }

  await retireNext(0);
  if (firstError !== undefined) {
    throw firstError;
  }
  return retiredOrder;
}

function advanceIsolateLive(
  broker: Broker,
  row: Lifetime,
  updatedLives: Record<string, CapabilityLive>,
  maxEpoch: number,
): void {
  for (const cap of row.plan.caps ?? []) {
    if (cap.kind !== "service" && cap.kind !== "daemon-stream" && cap.endpoint.confinement) {
      revokeIsolateScope(capLaunchKey(row.key, cap.id), broker);
      const currentLive = updatedLives[cap.id];
      if (currentLive?.kind === "isolate") {
        updatedLives[cap.id] = {
          ...currentLive,
          epoch: maxEpoch,
          binding: { ...currentLive.binding, generation: maxEpoch },
        };
      }
    }
  }
}

/** Immediately revokes in-flight K3 broker grants and advances isolate epochs when `scope.keyed` supersedes. */
function fenceSupersededEpoch(
  broker: Broker,
  row: Lifetime,
  cut: Cut,
): { readonly epoch: number; readonly capLives: Lifetime["capLives"] } {
  let maxEpoch = row.activeEpoch ?? 1;
  for (const scopeState of Object.values(cut.keyedScopes ?? {})) {
    if (scopeState.epoch > maxEpoch) {
      maxEpoch = scopeState.epoch;
    }
  }
  if (maxEpoch <= (row.activeEpoch ?? 1)) {
    return { epoch: maxEpoch, capLives: row.capLives };
  }
  const updatedLives: Record<string, CapabilityLive> = { ...(row.capLives ?? {}) };
  advanceIsolateLive(broker, row, updatedLives, maxEpoch);
  return { epoch: maxEpoch, capLives: updatedLives };
}

export { drainClusterFinalizers, fenceSupersededEpoch, pollClusterStreams, retireClusterCapabilities };
