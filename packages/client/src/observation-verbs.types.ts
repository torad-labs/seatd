import type { Result } from "@seatd/protocol/protocol-result";
import type { ActivityHistoryArguments, ActivityHistoryResult } from "@seatd/protocol/verb-activity-history";
import type { SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import type { ClientFailure } from "./client-failure.ts";

/** The verbs that read what the seats use and do, each behind its own capability. */
export interface ObservationClientVerbs {
  /** What each named seat's own scope uses, or every seat's when none is named, in one call, behind `seat-usage`. */
  seatUsage(seats?: readonly string[]): Promise<Result<SeatUsageResult, ClientFailure>>;
  /**
   * Each seat's record of the activity status reports, behind `activity-history`: one seat, named as the target so
   * an attach token may read its own, the seats listed, or every seat, over the last minutes asked or all of it.
   */
  activityHistory(request?: ActivityHistoryArguments): Promise<Result<ActivityHistoryResult, ClientFailure>>;
}
