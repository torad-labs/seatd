import type { ServiceCapability } from "@seatd/program/capabilities";
import type { Lifetime } from "./lifetime.types.ts";
import { digest } from "./values.policy.ts";

/** Pool rows belong to a run or, for named clients, a particular client within that run. */
function clientKey(row: Lifetime, client: ServiceCapability): string {
  if (client.serviceId === undefined) {
    return row.run;
  }
  return JSON.stringify([row.run, client.id]);
}

function provider(client: ServiceCapability): ServiceCapability {
  return { ...client, id: client.serviceId ?? client.id };
}

function serviceEndpointDigest(cap: ServiceCapability): string {
  const mapped: string[] = [];
  if (cap.endpoint?.stdio) {
    mapped.push(JSON.stringify(cap.endpoint.stdio));
  }
  return digest([
    cap.revision,
    JSON.stringify(cap.endpoint?.template ?? null),
    ...mapped,
    JSON.stringify(cap.endpoint?.catalog ?? null),
    JSON.stringify(cap.endpoint?.actions ?? cap.actions),
    String(cap.capacity),
    String(cap.queue),
  ]);
}

export { clientKey, provider, serviceEndpointDigest };
