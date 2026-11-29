import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";
import { sessionBlock } from "../views/session-view.policy.ts";

type SessionCommand = CommandOf<"sessionInspect" | "sessionBind" | "sessionClear">;
function sessionCall(
  command: SessionCommand,
  context: CommandContext,
): ReturnType<CommandContext["client"]["sessionInspect"]> {
  if (command.name === "sessionInspect") {
    return context.client.sessionInspect(command.seat);
  }
  if (command.name === "sessionBind") {
    return context.client.sessionBind({
      seat: command.seat,
      sessionId: command.sessionId,
      selection: command.selection,
    });
  }
  return context.client.sessionClear({ seat: command.seat, selection: command.selection });
}
export async function sessionIdentityCommand(
  command: SessionCommand,
  context: CommandContext,
): Promise<number> {
  const outcome = await sessionCall(command, context);
  return reportOutcome(context.report, {
    outcome,
    view: (result: SessionInspection) =>
      viewOf({
        wire: { ...result, candidates: result.candidates.map((candidate) => ({ ...candidate })) },
        out: sessionBlock({ verb: command.name, result, look: context.report.looks.out }),
      }),
  });
}
