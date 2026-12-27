import type { SeatRenameResult } from "@seatd/protocol/verb-seat-rename";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";
import { renamedBlock } from "../views/rename-view.policy.ts";

/** `seatd rename <seat> <new-name>`: calls the seat, and its harness session, by a new name (docs/architecture.md). */
export async function renameCommand(command: CommandOf<"rename">, context: CommandContext): Promise<number> {
  const outcome = await context.client.seatRename(command.seat, command.to);
  return reportOutcome(context.report, {
    outcome,
    view: (result: SeatRenameResult) =>
      viewOf({
        wire: {
          seat: result.seat,
          from: result.from,
          launchedAs: result.launchedAs,
          sessionNamed: result.isSessionNamed,
        },
        out: renamedBlock(result, context.report.looks.out),
      }),
  });
}
