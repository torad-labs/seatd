import type { ServiceCapability } from "@seatd/program/capabilities";
import type { Lifetime } from "./lifetime.types.ts";

/** Pool rows belong to a run or, for named clients, a particular client within that run. */
function clientKey(row: Lifetime, client: ServiceCapability): string {
  if (client.serviceId === undefined) {
    return row.run;
  }
  return JSON.stringify([row.run, client.id]);
}

export { clientKey };
