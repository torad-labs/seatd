import { PIPE_CONTROL_EFFORT_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { failureOf } from "../cli/exit-codes.policy.ts";
import { pipeControlFailureStatus } from "../cli/pipe-control-command.policy.ts";
import { reportNotDone, reportPipeControlFailure, reportSetting } from "./pipe-control-report.service.ts";

/** `seatd set-effort <seat> <effort> [--json]`: sets a live pipe seat's thinking effort. */
export async function setEffortCommand(
  command: CommandOf<"setEffort">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.setEffort(command.seat, command.effort);
  if (!outcome.ok) {
    const failure = failureOf(outcome.error);
    // A daemon that takes `pipe-control` but not the effort action cannot set it at all: that is `unsupported`,
    // which a caller must be able to tell from a seat that refused the level.
    const status = pipeControlFailureStatus(context.client.hasCapability(PIPE_CONTROL_EFFORT_CAPABILITY));
    return reportPipeControlFailure(context, { seat: command.seat, status, failure });
  }
  const result = outcome.value;
  if ("status" in result) {
    return reportNotDone(context, result);
  }
  return reportSetting(context, { result, field: "effort", value: result.effort, verb: "set" });
}
