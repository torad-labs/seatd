import type { JsonObject } from "@seatd/protocol/json-value.types";
import { VERB_TABLE } from "@seatd/protocol/verbs";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { IsolateCommand } from "../cli/isolate-command.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";

export async function isolateCommand(command: IsolateCommand, context: CommandContext): Promise<number> {
  const outcome = await context.client.call(command.verb, {
    args: command.args,
    read: VERB_TABLE[command.verb].readResult,
  });
  return reportOutcome(context.report, {
    outcome,
    view: (wire: JsonObject) => viewOf({ wire, out: [JSON.stringify(wire)] }),
  });
}
