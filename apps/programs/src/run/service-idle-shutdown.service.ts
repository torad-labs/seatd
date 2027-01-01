import type { ServiceCapability } from "@seatd/program/capabilities";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { serviceEndpointSpecFor, withServiceGate } from "./cluster-service.service.ts";
import { retireEndpoint } from "./endpoint-settled.adapter.ts";
import { provider, serviceEndpointDigest } from "./service-client-key.policy.ts";

async function retireIdleServiceProvider(
  ctx: { readonly root: string; readonly rows: Endpoints; readonly signal: AbortSignal },
  client: ServiceCapability,
  options?: { readonly closingRuns?: ReadonlySet<string> },
): Promise<void> {
  const cap = provider(client);
  if (cap.endpoint === undefined) {
    return;
  }
  const { endpoint } = cap;
  const gate = JSON.stringify([ctx.root, cap.id]);
  await withServiceGate(gate, async () => {
    if (ctx.rows.listServiceTickets(cap.id).length > 0) {
      return;
    }
    const saved = ctx.rows.readServiceEndpoint(cap.id);
    if (saved === undefined) {
      return;
    }
    const closingRuns = options?.closingRuns;
    const isReferencedByOpenRun = ctx.rows.pending().some((row) => {
      if (row.cancelled === true || closingRuns?.has(row.run) === true) {
        return false;
      }
      return (row.plan.caps ?? []).some((candidate) => {
        if (candidate.kind !== "service" || (candidate.serviceId ?? candidate.id) !== cap.id) {
          return false;
        }
        if (saved.endpointDigest !== undefined && candidate.endpoint !== undefined) {
          return serviceEndpointDigest(provider(candidate)) === saved.endpointDigest;
        }
        return true;
      });
    });
    if (isReferencedByOpenRun) {
      return;
    }
    await retireEndpoint(
      ctx.root,
      serviceEndpointSpecFor(cap, {
        run: `service:${cap.id}`,
        key: saved.key,
        deadline: Date.now() + endpoint.cleanupMs,
      }),
      ctx.signal,
    );
    ctx.rows.deleteServiceEndpoint(cap.id);
  });
}

export { retireIdleServiceProvider };
