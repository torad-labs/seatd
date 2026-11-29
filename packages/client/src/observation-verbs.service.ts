import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import {
  ACTIVITY_HISTORY_CAPABILITY,
  type ActivityHistoryArguments,
  type ActivityHistoryResult,
} from "@seatd/protocol/verb-activity-history";
import { SEAT_USAGE_CAPABILITY, type SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import type { ClientFailure } from "./client-failure.ts";
import { unadvertisedFailure } from "./launch-capabilities.service.ts";
import type { ObservationClientVerbs } from "./observation-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

/** A refusal, made here before anything is sent, for a verb whose capability the daemon's hello lacks. */
function unadvertised<Value>(capability: string): Promise<Result<Value, ClientFailure>> {
  return Promise.resolve({ ok: false, error: unadvertisedFailure(capability) });
}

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
  const isAdvertised = (capability: string): boolean => connection.hello.capabilities.includes(capability);
  return {
    seatUsage: (seats?: readonly string[]): Promise<Result<SeatUsageResult, ClientFailure>> => {
      if (!isAdvertised(SEAT_USAGE_CAPABILITY)) {
        return unadvertised(SEAT_USAGE_CAPABILITY);
      }
      if (seats === undefined) {
        return connection.sendVerb("seatUsage", {});
      }
      return connection.sendVerb("seatUsage", { seats: [...seats] });
    },
    activityHistory: (
      request: ActivityHistoryArguments = {},
    ): Promise<Result<ActivityHistoryResult, ClientFailure>> => {
      if (!isAdvertised(ACTIVITY_HISTORY_CAPABILITY)) {
        return unadvertised(ACTIVITY_HISTORY_CAPABILITY);
      }
      return connection.sendVerb("activityHistory", historyArgumentsJson(request));
    },
  };
}

export type { ObservationClientVerbs } from "./observation-verbs.types.ts";
