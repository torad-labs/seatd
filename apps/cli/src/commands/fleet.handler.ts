import { FLEET_CAPABILITY, type FleetSnapshot, readFleetReply } from "@seatd/protocol/fleet";
import type { CommandContext } from "../cli/command-context.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import type { FleetCommand } from "../cli/fleet-command.policy.ts";
import { reportFailure, reportOutcome, viewOf } from "../cli/report.service.ts";
import { fleetLines } from "../views/fleet-view.policy.ts";
import { showChanges } from "./fleet-changes.service.ts";
import { fleetCurrentCommand } from "./fleet-current.service.ts";
import { dispatchFleet } from "./fleet-dispatch.service.ts";
import { reviewFleet } from "./fleet-review.service.ts";
import { followFleet } from "./fleet-watch.service.ts";

type Reply = Extract<ReturnType<typeof readFleetReply>, { ok: true }>["value"];

function isSnapshot(reply: Reply): reply is Extract<Reply, FleetSnapshot> {
  return typeof reply.cursor === "string";
}

export async function fleetCommand(
  command: FleetCommand,
  context: CommandContext & { readonly root: string },
): Promise<number> {
  const { client, report } = context;
  if (command.isCurrent === true) {
    return fleetCurrentCommand(context);
  }
  if (!client.hasCapability(FLEET_CAPABILITY)) {
    return reportFailure(report, {
      failure: {
        error: "BACKEND_DENIED",
        reason: "daemon does not offer fleet-v1",
        exitCode: EXIT_CODE.refused,
      },
    });
  }
  const { local, request } = command;
  if (local?.kind === "follow") {
    let after: string | undefined;
    if (request.action === "watch") {
      ({ after } = request);
    }
    return followFleet(after, context);
  }
  if (request.action === "dispatch") {
    return dispatchFleet(request, context);
  }
  if (request.action === "show" && local?.kind === "review") {
    const { id, attempt } = request;
    return reviewFleet({ id, attempt, ...local }, context);
  }
  const outcome = await client.call("fleet", { args: command.request, read: readFleetReply });
  // The daemon authorizes the snapshot before any local repository is opened.
  if (local?.kind === "changes" && outcome.ok) {
    if (!isSnapshot(outcome.value)) {
      return reportFailure(report, {
        failure: { error: "PROTOCOL", reason: "expected a fleet snapshot", exitCode: EXIT_CODE.refused },
      });
    }
    return showChanges({ ...local, tasks: outcome.value.tasks }, context);
  }
  return reportOutcome(report, {
    outcome,
    view: (wire: Reply) => {
      if (report.isJson) {
        return viewOf({ wire, out: [] });
      }
      const out = fleetLines(wire, {
        root: context.root,
        now: Date.now(),
        isAttention: command.isAttention,
        isArchive: command.request.action === "archive",
      });
      return viewOf({ wire, out });
    },
  });
}
