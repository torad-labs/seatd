import {
  FLEET_CURRENT_CAPABILITY,
  FLEET_CURRENT_VERSION,
  type FleetCurrentReply,
  readFleetCurrentReply,
} from "@seatd/protocol/fleet-current";
import type { CommandContext } from "../cli/command-context.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportOutcome, type View, viewOf } from "../cli/report.service.ts";
import { fleetCurrentLines } from "../views/fleet-current-view.policy.ts";

/**
 * Reads this seat's own active assignment, and only that. The one request is the supported version; the reply is
 * read through the allowlist of the wire contract, so the result carries those eleven fields and no other, and a
 * daemon that sends anything else is refused rather than echoed. Nothing is sent, started or woken.
 */
export async function fleetCurrentCommand(context: CommandContext): Promise<number> {
  const { client, report } = context;
  if (!client.hasCapability(FLEET_CURRENT_CAPABILITY)) {
    return reportFailure(report, {
      failure: {
        error: "BACKEND_DENIED",
        reason: `daemon does not offer ${FLEET_CURRENT_CAPABILITY}`,
        exitCode: EXIT_CODE.refused,
      },
    });
  }
  const outcome = await client.call("fleetCurrent", {
    args: { version: FLEET_CURRENT_VERSION },
    read: readFleetCurrentReply,
  });
  return reportOutcome(report, {
    outcome,
    view: ({ current }: FleetCurrentReply): View =>
      viewOf({ wire: current, out: fleetCurrentLines(current) }),
  });
}
