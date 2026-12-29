import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import type { ActivityHistoryArguments, ActivityHistoryResult } from "@seatd/protocol/verb-activity-history";
import type { SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import type { ClientFailure } from "./client-failure.ts";
import type { ObservationClientVerbs } from "./observation-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

/** The history's arguments as the wire carries them: what is not asked for is left out. */
function historyArgumentsJson(request: ActivityHistoryArguments): JsonObject {
  let window: JsonObject = {};
  if (request.sinceMinutes !== undefined) {
    window = { sinceMinutes: request.sinceMinutes };
  }
  if ("seat" in request) {
    return { ...window, seat: request.seat };
  }
  if (request.seats !== undefined) {
    return { ...window, seats: [...request.seats] };
  }
  return window;
}

export function observationVerbsOf(connection: SeatdConnection): ObservationClientVerbs {
  return {
    seatUsage: (seats?: readonly string[]): Promise<Result<SeatUsageResult, ClientFailure>> => {
      if (seats === undefined) {
        return connection.sendVerb("seatUsage", {});
      }
      return connection.sendVerb("seatUsage", { seats: [...seats] });
    },
    activityHistory: (
      request: ActivityHistoryArguments = {},
    ): Promise<Result<ActivityHistoryResult, ClientFailure>> =>
      connection.sendVerb("activityHistory", historyArgumentsJson(request)),
  };
}

export type { ObservationClientVerbs } from "./observation-verbs.types.ts";
