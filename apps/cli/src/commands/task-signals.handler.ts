import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readTaskSignalReply, TASK_SIGNALS_CAPABILITY } from "@seatd/protocol/task-signals";
import type { CommandContext } from "../cli/command-context.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportOutcome, viewOf } from "../cli/report.service.ts";
import type { TaskSignalsCommand } from "../cli/task-signals-command.policy.ts";

/** No fallback to labels or ordinary subscriptions on earlier daemons. */
export async function taskSignalsCommand(
  command: TaskSignalsCommand,
  context: CommandContext,
): Promise<number> {
  const { client, report } = context;
  if (!client.hasCapability(TASK_SIGNALS_CAPABILITY)) {
    return reportFailure(report, {
      failure: {
        error: "BACKEND_DENIED",
        reason: "daemon does not offer task signals",
        exitCode: EXIT_CODE.refused,
      },
    });
  }
  const outcome = await client.call("taskSignals", { args: command.request, read: readTaskSignalReply });
  if (command.isJsonl && outcome.ok) {
    const { events } = outcome.value;
    if (!Array.isArray(events)) {
      return reportFailure(report, {
        failure: { error: "PROTOCOL", reason: "expected task signal events", exitCode: EXIT_CODE.refused },
      });
    }
    for (const event of events) {
      report.output.out(JSON.stringify(event));
    }
    return EXIT_CODE.ok;
  }
  return reportOutcome(report, {
    outcome,
    view: (wire: JsonObject) => {
      if (wire.enabled === false) {
        return viewOf({ wire, out: ["task signals disabled"] });
      }
      if (Array.isArray(wire.events)) {
        return viewOf({ wire, out: wire.events.map((event) => JSON.stringify(event)) });
      }
      return viewOf({ wire, out: [JSON.stringify(wire)] });
    },
  });
}
