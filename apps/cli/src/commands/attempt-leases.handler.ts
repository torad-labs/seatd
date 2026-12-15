import {
  ATTEMPT_LEASES_CAPABILITY,
  ATTEMPT_LEASES_VERB,
  readAttemptLeaseReply,
} from "@seatd/protocol/attempt-leases";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { AttemptLeasesCommand } from "../cli/attempt-leases-command.policy.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportOutcome, viewOf } from "../cli/report.service.ts";

export async function attemptLeasesCommand(
  command: AttemptLeasesCommand,
  context: CommandContext,
): Promise<number> {
  const { client, report } = context;
  if (!client.hasCapability(ATTEMPT_LEASES_CAPABILITY)) {
    return reportFailure(report, {
      failure: {
        error: "BACKEND_DENIED",
        reason: "daemon does not offer attempt leases",
        exitCode: EXIT_CODE.refused,
      },
    });
  }
  const outcome = await client.call(ATTEMPT_LEASES_VERB, {
    args: { ...command.request },
    read: readAttemptLeaseReply,
  });
  if (command.isJsonl && outcome.ok) {
    const { events, status, hasMore } = outcome.value;
    if (!Array.isArray(events) || status === "revoked" || status === "lost") {
      return reportFailure(report, {
        failure: {
          error: "BACKEND_DENIED",
          reason: "attempt evidence unavailable or incomplete",
          exitCode: EXIT_CODE.refused,
        },
      });
    }
    for (const event of events) {
      report.output.out(JSON.stringify(event));
    }
    if (hasMore === true) {
      report.output.err("more records available; use --json for continuation cursors");
    }
    return EXIT_CODE.ok;
  }
  return reportOutcome(report, {
    outcome,
    view: (wire: JsonObject) => viewOf({ wire, out: [JSON.stringify(wire)] }),
  });
}
