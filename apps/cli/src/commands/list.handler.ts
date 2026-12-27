import { type FolderPlace, folderPlacesOf } from "@seatd/client/folder-place";
import { GIT_FILES } from "@seatd/client/git-files";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { ok, type ParseResult } from "@seatd/protocol/protocol-result";
import { DEFAULT_SEAT_KIND } from "@seatd/protocol/seat-classification";
import { type ListResult, readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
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

function matchesFilter(row: SeatRow, command: CommandOf<"list">): boolean {
  if (command.kind !== undefined && (row.kind ?? DEFAULT_SEAT_KIND) !== command.kind) {
    return false;
  }
  if (command.shouldExcludeEphemeral && row.isEphemeral === true) {
    return false;
  }
  return true;
}

function filterListReply(listed: ListReply, command: CommandOf<"list">): ListReply {
  if (command.kind === undefined && !command.shouldExcludeEphemeral) {
    return listed;
  }
  const keptIndices: number[] = [];
  const seats = listed.list.seats.filter((row, index) => {
    const keep = matchesFilter(row, command);
    if (keep) {
      keptIndices.push(index);
    }
    return keep;
  });
  let reply: JsonValue = listed.reply;
  if (isJsonObjectValue(listed.reply) && Array.isArray(listed.reply.seats)) {
    const rawSeats = listed.reply.seats;
    const filtered: JsonObject = {
      ...listed.reply,
      seats: keptIndices.flatMap((index) => {
        const entry = rawSeats[index];
        if (entry === undefined) {
          return [];
        }
        return [entry];
      }),
    };
    reply = filtered;
  }
  return { reply, list: { seats } };
}

async function programsOf(context: CommandContext): Promise<string[]> {
  const { client } = context;
  if (!client.hasCapability("program-control-v1")) {
    return [];
  }
  const identity = await client.whoami();
  if (!identity.ok || identity.value.kind !== "host") {
    return [];
  }
  const programs = await client.listPrograms();
  if (!(Array.isArray(programs) && programs.every((id: unknown) => typeof id === "string"))) {
    throw new Error("Invalid program roster");
  }
  return programs;
}

/**
 * `list`: the live seats. `--json` prints the daemon's reply as it came (filtered when `--kind` or
 * `--exclude-ephemeral` is given). A person reads them grouped as `--by` asks, each seat's repository and work read
 * from its folder's git files on this host, where the command runs and so where its seats run, `--remote` included,
 * and each seat's last half hour of activity.
 */
export async function listCommand(command: CommandOf<"list">, context: CommandContext): Promise<number> {
  const [outcome, records] = await Promise.all([
    context.client.call("list", { read: listReplyOf }),
    recentRecordsOf(context),
  ]);
  let filtered = outcome;
  if (outcome.ok) {
    filtered = ok(filterListReply(outcome.value, command));
  }
  let places: ReadonlyMap<string, FolderPlace> = new Map();
  if (filtered.ok && !context.report.isJson) {
    const folders = filtered.value.list.seats.flatMap((row) => row.workDir ?? []);
    places = await folderPlacesOf({ files: GIT_FILES, folders });
  }
  let programs: string[] = [];
  if (filtered.ok) {
    programs = await programsOf(context);
  }
  return reportOutcome(context.report, {
    outcome: filtered,
    view: (listed: ListReply) => {
      const seats = placedSeatsOf({ rows: listed.list.seats, places, home: context.environment.env.HOME });
      const recent = records && { records, now: Date.now(), minutes: RECENT_MINUTES };
      const out = rosterBlock({ seats, levels: command.levels, look: context.report.looks.out, recent });
      if (programs.length > 0 && isJsonObjectValue(listed.reply)) {
        return viewOf({
          wire: { ...listed.reply, programs },
          out: [...out, ["Programs"], ...programs.map((id) => ["  ", id])],
        });
      }
      return viewOf({ wire: listed.reply, out });
    },
  });
}
