import type { LeaderDelivery } from "@seatd/protocol/verb-signal-leader";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { reportFailure, reportOutcome, viewOf } from "../cli/report.service.ts";
import { actionBlock, named } from "../views/action-view.policy.ts";

/** Why nothing was sent, in the words of what the daemon answered. */
function notSentReason(input: {
  readonly seat: string;
  readonly signal: string;
  readonly delivery: string;
}): string {
  const { seat, signal, delivery } = input;
  switch (delivery) {
    case "gone":
      return `${seat}'s leader had already ended, so ${signal} was not sent`;
    case "refused":
      return `the system would not deliver ${signal} to ${seat}'s leader, so nothing was sent`;
    case "unknown":
      return `seatd cannot confirm which process is ${seat}'s leader, so ${signal} was not sent`;
    default:
      return `the daemon answered ${delivery}, which this seatd does not read, so assume ${signal} was not sent`;
  }
}

/**
 * `signal`: one named signal to the seat's leader process, as `kill -SIGNAL <pid>` would reach it and no further, by
 * the life seatd recorded for it and never by a pid read earlier. Only an answer of `sent` is a success: every other
 * answer means nothing was sent, and exits as a refusal does.
 */
export async function signalCommand(command: CommandOf<"signal">, context: CommandContext): Promise<number> {
  const { seat, signal } = command;
  const outcome = await context.client.signalLeader(seat, signal);
  if (outcome.ok && outcome.value.delivery !== "sent") {
    const { delivery } = outcome.value;
    return reportFailure(context.report, {
      failure: {
        exitCode: EXIT_CODE.refused,
        error: "NOT_SENT",
        reason: notSentReason({ seat, signal, delivery }),
      },
      result: { seat, signal, delivery },
    });
  }
  return reportOutcome(context.report, {
    outcome,
    view: (value: { readonly delivery: LeaderDelivery | "unknown" }) =>
      viewOf({
        wire: { seat, signal, delivery: value.delivery },
        out: actionBlock({
          look: context.report.looks.out,
          text: [`sent ${signal} to `, named(seat), "'s leader"],
        }),
      }),
  });
}
