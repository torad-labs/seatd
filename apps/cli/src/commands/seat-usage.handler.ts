import type { SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";
import { seatUsageBlock, seatUsageWire } from "../views/seat-usage-view.policy.ts";

/** The seats the line named, or nothing, which asks for every seat. */
function namedSeats(command: CommandOf<"seatUsage">): readonly string[] | undefined {
  const { seats } = command;
  if (seats.length === 0) {
    return undefined;
  }
  return seats;
}

/** `seatd seatUsage [<seat>...]`: what each seat's own scope uses, every seat's when none is named, in one call. */
export async function seatUsageCommand(
  command: CommandOf<"seatUsage">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.seatUsage(namedSeats(command));
  return reportOutcome(context.report, {
    outcome,
    view: (result: SeatUsageResult) =>
      viewOf({
        wire: seatUsageWire(result),
        out: seatUsageBlock(result, context.report.looks.out),
      }),
  });
}
