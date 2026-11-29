import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { StatusActivity } from "@seatd/protocol/verb-results-status";

export function statusActivityWire(activity: StatusActivity): JsonObject {
  const wire: JsonObject = {
    state: activity.state,
    source: activity.source,
    observedAt: activity.observedAt,
    lastOutputAt: activity.lastOutputAt ?? null,
  };
  if (activity.evidence === undefined) {
    return wire;
  }
  return {
    ...wire,
    evidence: {
      ...activity.evidence,
      cpuDeltaTicks: activity.evidence.cpuDeltaTicks ?? null,
      uncertainties: [...activity.evidence.uncertainties],
    },
  };
}
