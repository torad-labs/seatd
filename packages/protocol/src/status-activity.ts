import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  isNumber,
  type OrUnknown,
  objectOf,
  requireMember,
  requireNullable,
  requireNumber,
} from "./result-field-readers.ts";
import { readActivityEvidence, type StatusActivityEvidence } from "./status-activity-evidence.ts";

export interface StatusActivity {
  readonly state: OrUnknown<"working" | "idle" | "waiting" | "dead">;
  readonly source: OrUnknown<"process" | "profile" | "output">;
  readonly observedAt: number;
  readonly lastOutputAt: number | undefined;
  readonly silenceMs?: number | undefined;
  readonly evidence?: StatusActivityEvidence;
}

/**
 * The state the daemon assessed: the evidence's own when it carries one, `unknown` included. Protocol 1's `state`
 * reports an unknown assessment as working, so only a reading from a daemon that sends no evidence falls back to it.
 */
export function assessedActivityState(activity: StatusActivity): StatusActivity["state"] {
  return activity.evidence?.state ?? activity.state;
}

export function readStatusActivity(
  result: JsonObject,
  options: {
    readonly states: readonly Exclude<StatusActivity["state"], "unknown">[];
    readonly sources: readonly Exclude<StatusActivity["source"], "unknown">[];
  },
): ParseResult<{ readonly activity?: StatusActivity }> {
  if (result.activity === undefined || result.activity === null) {
    return ok({});
  }
  const section = objectOf(result.activity);
  if (!section.ok) {
    return section;
  }
  const state = requireMember(section.value, "state", { members: options.states });
  if (!state.ok) {
    return state;
  }
  const source = requireMember(section.value, "source", { members: options.sources });
  if (!source.ok) {
    return source;
  }
  const observedAt = requireNumber(section.value, "observedAt");
  if (!observedAt.ok) {
    return observedAt;
  }
  const lastOutputAt = requireNullable(section.value, "lastOutputAt", { isValue: isNumber });
  if (!lastOutputAt.ok) {
    return lastOutputAt;
  }
  let silenceMs: number | undefined;
  const { silenceMs: rawSilence } = section.value;
  if (rawSilence !== undefined && rawSilence !== null) {
    if (!isNumber(rawSilence)) {
      return malformed("reply activity has invalid silenceMs");
    }
    silenceMs = rawSilence;
  }
  const evidence = readActivityEvidence(section.value);
  if (!evidence.ok) {
    return evidence;
  }
  return ok({
    activity: {
      ...evidence.value,
      state: state.value,
      source: source.value,
      observedAt: observedAt.value,
      lastOutputAt: lastOutputAt.value,
      ...(silenceMs !== undefined && { silenceMs }),
    },
  });
}
