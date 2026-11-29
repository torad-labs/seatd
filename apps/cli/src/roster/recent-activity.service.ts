import type { SeatdClient } from "@seatd/client/seatd-client";
import { RECENT_MINUTES, type StripRecord } from "../views/activity-strip.policy.ts";

/**
 * Every seat's record of the last half hour its strip covers, read in one `activityHistory` call and kept by seat,
 * for `list` and `top`. None where the read fails, the client's refusal to ask a daemon that keeps no history
 * included, which leaves the seats without strips.
 */
export async function readRecentActivity(
  client: SeatdClient,
): Promise<ReadonlyMap<string, StripRecord> | undefined> {
  const read = await client.activityHistory({ sinceMinutes: RECENT_MINUTES });
  if (!read.ok) {
    return undefined;
  }
  return new Map(read.value.seats.map((history) => [history.seat, history]));
}
