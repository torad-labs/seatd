import type { ActivityHistoryArguments, ActivityHistoryResult } from "@seatd/protocol/verb-activity-history";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";
import { activityHistoryBlock } from "../views/activity-history-view.policy.ts";

/** The minutes a strip covers when the line asks for none: the hour the daemon keeps at least. */
const DEFAULT_MINUTES = 60;
const MS_PER_MINUTE = 60_000;
/** What a strip is drawn after: the indent before it. */
const STRIP_INDENT = 2;

/**
 * What the call asks for: one seat as the verb's target, so an attach token may read its own; the seats named; or
 * every seat; over the minutes the line gave.
 */
function historyArgumentsOf(command: CommandOf<"activityHistory">): ActivityHistoryArguments {
  const { seats, sinceMinutes } = command;
  let window: { readonly sinceMinutes?: number } = {};
  if (sinceMinutes !== undefined) {
    window = { sinceMinutes };
  }
  const [only] = seats;
  if (seats.length === 1 && only !== undefined) {
    return { ...window, seat: only };
  }
  if (seats.length === 0) {
    return window;
  }
  return { ...window, seats };
}

/**
 * The minutes each strip covers: those asked, or the hour, cut to the hour or the oldest record's start, whichever
 * reaches further back, and to what the terminal's width holds.
 */
function stripMinutesOf(
  command: CommandOf<"activityHistory">,
  drawn: { readonly result: ActivityHistoryResult; readonly now: number; readonly width: number | undefined },
): number {
  const { result, now, width } = drawn;
  const recorded = result.seats.map((history) => Math.ceil((now - history.since) / MS_PER_MINUTE));
  const asked = Math.ceil(command.sinceMinutes ?? DEFAULT_MINUTES);
  const minutes = Math.min(asked, Math.max(DEFAULT_MINUTES, ...recorded));
  if (width === undefined) {
    return minutes;
  }
  return Math.max(1, Math.min(minutes, width - STRIP_INDENT));
}

/** The reply as `--json` prints it. */
function historyJson(result: ActivityHistoryResult): Parameters<typeof viewOf>[0]["wire"] {
  return {
    seats: result.seats.map((history) => ({
      seat: history.seat,
      since: history.since,
      held: history.held && { ...history.held },
      changes: history.changes.map((change) => ({ ...change })),
    })),
  };
}

/** `seatd activityHistory [<seat>...] [--since <minutes>]`: each seat's record of activity, in one call. */
export async function activityHistoryCommand(
  command: CommandOf<"activityHistory">,
  context: CommandContext,
): Promise<number> {
  const outcome = await context.client.activityHistory(historyArgumentsOf(command));
  const look = context.report.looks.out;
  return reportOutcome(context.report, {
    outcome,
    view: (result: ActivityHistoryResult) => {
      const now = Date.now();
      const minutes = stripMinutesOf(command, { result, now, width: look.width });
      return viewOf({
        wire: historyJson(result),
        out: activityHistoryBlock(result, { look, now, minutes }),
      });
    },
  });
}
