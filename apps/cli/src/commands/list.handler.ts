import { type FolderPlace, folderPlacesOf } from "@seatd/client/folder-place";
import { GIT_FILES } from "@seatd/client/git-files";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { ok, type ParseResult } from "@seatd/protocol/protocol-result";
import { type ListResult, readListResult } from "@seatd/protocol/verb-results-roster";
import type { CommandContext } from "../cli/command-context.types.ts";
import type { CommandOf } from "../cli/command-line.policy.ts";
import { reportOutcome, viewOf } from "../cli/report.service.ts";
import { readRecentActivity } from "../roster/recent-activity.service.ts";
import { placedSeatsOf } from "../roster/roster-groups.policy.ts";
import { RECENT_MINUTES, type StripRecord } from "../views/activity-strip.policy.ts";
import { rosterBlock } from "../views/roster-view.policy.ts";

/** The daemon's list reply as it came, which `--json` prints, and the rows this build reads of it. */
interface ListReply {
  readonly reply: JsonValue;
  readonly list: ListResult;
}

function listReplyOf(reply: JsonValue): ParseResult<ListReply> {
  const list = readListResult(reply);
  if (!list.ok) {
    return list;
  }
  return ok({ reply, list: list.value });
}

/** Each seat's recent activity for its strip, and none for `--json`, which prints the list reply alone. */
async function recentRecordsOf(
  context: CommandContext,
): Promise<ReadonlyMap<string, StripRecord> | undefined> {
  if (context.report.isJson) {
    return undefined;
  }
  return await readRecentActivity(context.client);
}

/**
 * `list`: the live seats. `--json` prints the daemon's reply as it came. A person reads them grouped as
 * `--by` asks, each seat's repository and work read from its folder's git files on this host, where the
 * command runs and so where its seats run, `--remote` included, and each seat's last half hour of activity.
 */
export async function listCommand(command: CommandOf<"list">, context: CommandContext): Promise<number> {
  const [outcome, records] = await Promise.all([
    context.client.call("list", { read: listReplyOf }),
    recentRecordsOf(context),
  ]);
  let places: ReadonlyMap<string, FolderPlace> = new Map();
  if (outcome.ok && !context.report.isJson) {
    const folders = outcome.value.list.seats.flatMap((row) => row.workDir ?? []);
    places = await folderPlacesOf({ files: GIT_FILES, folders });
  }
  return reportOutcome(context.report, {
    outcome,
    view: (listed: ListReply) => {
      const seats = placedSeatsOf({ rows: listed.list.seats, places, home: context.environment.env.HOME });
      const recent = records && { records, now: Date.now(), minutes: RECENT_MINUTES };
      const out = rosterBlock({ seats, levels: command.levels, look: context.report.looks.out, recent });
      return viewOf({ wire: listed.reply, out });
    },
  });
}
