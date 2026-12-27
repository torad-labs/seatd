import type { ClientFailure } from "@seatd/client/client-failure";
import { GIT_FILES } from "@seatd/client/git-files";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { type WorkingFolder, workingFoldersOf } from "@seatd/client/working-folder";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import type { GroupStatusResult } from "@seatd/protocol/verb-group";
import { readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
import { isSeatUsageGap, type SeatScopeUsage, type SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import { readRecentActivity } from "../roster/recent-activity.service.ts";
import { placedSeatsOf } from "../roster/roster-groups.policy.ts";
import type { TopFrame } from "./top-frame.types.ts";

/*
 * One reading of the daemon for `seatd top`: the list, and beside it in the same moment each seat's usage and its
 * last half hour of activity, then the status of each resource group a seat is in. Only the list must answer: the
 * rest, refused, by the client where the daemon does not advertise the verb or by the daemon, leaves its columns
 * empty. Each folder's place in git is read once, the first time a seat is seen working in it, as a seat's folder
 * does not move while it runs.
 */

/** Each folder's place, kept across readings. */
type Places = Map<string, WorkingFolder>;

async function usageOf(client: SeatdClient): Promise<SeatUsageResult | undefined> {
  const read = await client.seatUsage();
  if (!read.ok) {
    return undefined;
  }
  return read.value;
}

/** The status of each resource group a seat is in, those the daemon would not read left out. */
async function groupsOf(
  client: SeatdClient,
  rows: readonly SeatRow[],
): Promise<ReadonlyMap<string, GroupStatusResult>> {
  const names = [...new Set(rows.flatMap((row) => row.group ?? []))];
  const read = await Promise.all(names.map((group) => client.groupStatus(group)));
  const groups = new Map<string, GroupStatusResult>();
  for (const status of read) {
    if (status.ok) {
      groups.set(status.value.group, status.value);
    }
  }
  return groups;
}

async function placesFor(places: Places, rows: readonly SeatRow[]): Promise<Places> {
  const unread = rows.flatMap((row) => row.workDir ?? []).filter((folder) => !places.has(folder));
  if (unread.length > 0) {
    for (const [folder, place] of await workingFoldersOf({ files: GIT_FILES, folders: unread })) {
      places.set(folder, place);
    }
  }
  return places;
}

function usageBySeat(usage: SeatUsageResult | undefined): ReadonlyMap<string, SeatScopeUsage> | undefined {
  if (usage === undefined) {
    return undefined;
  }
  return new Map(
    usage.seats
      .filter((seat): seat is SeatScopeUsage => !isSeatUsageGap(seat))
      .map((seat) => [seat.seat, seat]),
  );
}

/** Reads the daemon once, or answers why the list could not be read. */
async function readTop(
  client: SeatdClient,
  input: { readonly places: Places; readonly home: string | undefined; now(): number },
): Promise<Result<TopFrame, ClientFailure>> {
  const [listed, usageReply, records] = await Promise.all([
    client.call("list", { read: readListResult }),
    usageOf(client),
    readRecentActivity(client),
  ]);
  if (!listed.ok) {
    return listed;
  }
  const rows = listed.value.seats;
  const [places, groups] = await Promise.all([placesFor(input.places, rows), groupsOf(client, rows)]);
  return ok({
    at: input.now(),
    seats: placedSeatsOf({ rows, places, home: input.home }),
    usageReply,
    usage: usageBySeat(usageReply),
    records,
    groups,
  });
}

export { readTop };
