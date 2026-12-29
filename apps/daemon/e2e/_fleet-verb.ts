import type { SeatdClient } from "@seatd/client/seatd-client";
import { type FleetTask, readFleetReply } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { unwrap } from "./_harness.ts";

/** The reply of one `fleet` call the daemon must accept. */
export async function callFleet(client: SeatdClient, args: JsonObject): Promise<JsonObject> {
  return unwrap(await client.call("fleet", { args, read: readFleetReply }));
}

/** The one task a `fleet` call answers. */
export async function fleetTask(client: SeatdClient, args: JsonObject): Promise<FleetTask> {
  const reply: { readonly task: FleetTask } | { readonly tasks: readonly FleetTask[] } = unwrap(
    await client.call("fleet", { args, read: readFleetReply }),
  );
  if (!("task" in reply)) {
    throw new Error("the fleet reply has no one task");
  }
  return reply.task;
}
