import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";
import { actionBlock, named } from "../views/action-view.policy.ts";

/**
 * `seatd resize <seat> <cols>x<rows>`: sets the seat's canonical grid through the `resize` verb, so its PTY
 * and screen change together, every viewer sees the new size and the program redraws for it. It never
 * sends the viewport arm, which would move only this connection's crop.
 */
export async function resizeCommand(command: CommandOf<"resize">, context: CommandContext): Promise<number> {
  const { seat, cols, rows } = command;
  const outcome = await context.client.resize({ seat, cols, rows });
  return reportOutcome(context.report, {
    outcome,
    view: () =>
      viewOf({
        wire: { seat, cols, rows },
        out: actionBlock({
          look: context.report.looks.out,
          text: ["resized ", named(seat), ` to ${cols}x${rows}`],
        }),
      }),
  });
}
