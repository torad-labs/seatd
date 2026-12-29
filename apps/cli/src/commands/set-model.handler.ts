import { PIPE_CONTROL_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { failureOf } from "../cli/exit-codes.policy.ts";
import { pipeControlFailureStatus } from "../cli/pipe-control-command.policy.ts";
import { reportNotDone, reportPipeControlFailure, reportSetting } from "./pipe-control-report.service.ts";

/** `seatd set-model <seat> <model> [--json]`: switches a live Desktop pipe seat's model. */
export async function setModelCommand(
  command: CommandOf<"setModel">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.setModel(command.seat, command.model);
  if (!outcome.ok) {
    const failure = failureOf(outcome.error);
    const status = pipeControlFailureStatus(context.client.hasCapability(PIPE_CONTROL_CAPABILITY));
    return reportPipeControlFailure(context, { seat: command.seat, status, failure });
  }
  const result = outcome.value;
  if ("status" in result) {
    return reportNotDone(context, result);
  }
  return reportSetting(context, { result, field: "model", value: result.model, verb: "switched" });
}
