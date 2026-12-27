import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";
import { actionBlock, named } from "../views/action-view.policy.ts";

/*
 * `bypassOnFirstLaunch` (docs/architecture.md section 3): records the one-shot fact that the session's first
 * matching launch runs in bypass. The daemon holds it for ten minutes and forgets it at the matching
 * launch, so the command's work is one record and its answer says that it was taken.
 */

/** `bypassOnFirstLaunch <sessionId>`: the session's first matching launch runs in bypass, once. */
export async function bypassOnFirstLaunchCommand(
  command: CommandOf<"bypassOnFirstLaunch">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.bypassOnFirstLaunch(command.sessionId);
  return reportOutcome(context.report, {
    outcome,
    view: () =>
      viewOf({
        wire: {},
        out: actionBlock({
          look: context.report.looks.out,
          text: [
            "the first matching launch of ",
            named(command.sessionId),
            " is set to run in bypass, and the fact is forgotten once it is applied",
          ],
        }),
      }),
  });
}
