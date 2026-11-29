import type { JsonObject } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import {
  isNumber,
  type OrUnknown,
  objectOf,
  requireMember,
  requireNullable,
  requireNumber,
  requireString,
  requireStringArray,
} from "./result-field-readers.ts";

const EVIDENCE_STATES = ["working", "idle", "waiting", "dead", "unknown"] as const;
const PROCESS_COVERAGE = ["scope", "tree", "unknown"] as const;

/** Additive to protocol 1: legacy activity.state retains its original enum. */
export interface StatusActivityEvidence {
  readonly state: OrUnknown<(typeof EVIDENCE_STATES)[number]>;
  readonly reason: string;
  readonly coverage: OrUnknown<(typeof PROCESS_COVERAGE)[number]>;
  readonly sampledAt: number;
  readonly processCount: number;
  readonly cpuDeltaTicks: number | undefined;
  readonly terminalInputCount: number;
  readonly uncertainties: readonly string[];
}

export function readActivityEvidence(
  activity: JsonObject,
): ParseResult<{ readonly evidence?: StatusActivityEvidence }> {
  if (activity.evidence === undefined) {
    return ok({});
  }
  const section = objectOf(activity.evidence);
  if (!section.ok) {
    return section;
  }
  const state = requireMember(section.value, "state", { members: EVIDENCE_STATES });
  if (!state.ok) {
    return state;
  }
  const reason = requireString(section.value, "reason");
  if (!reason.ok) {
    return reason;
  }
  const coverage = requireMember(section.value, "coverage", { members: PROCESS_COVERAGE });
  if (!coverage.ok) {
    return coverage;
  }
  const sampledAt = requireNumber(section.value, "sampledAt");
  if (!sampledAt.ok) {
    return sampledAt;
  }
  const processCount = requireNumber(section.value, "processCount");
  if (!processCount.ok) {
    return processCount;
  }
  const cpuDeltaTicks = requireNullable(section.value, "cpuDeltaTicks", { isValue: isNumber });
  if (!cpuDeltaTicks.ok) {
    return cpuDeltaTicks;
  }
  const terminalInputCount = requireNumber(section.value, "terminalInputCount");
  if (!terminalInputCount.ok) {
    return terminalInputCount;
  }
  const uncertainties = requireStringArray(section.value, "uncertainties");
  if (!uncertainties.ok) {
    return uncertainties;
  }
  return ok({
    evidence: {
      state: state.value,
      reason: reason.value,
      coverage: coverage.value,
      sampledAt: sampledAt.value,
      processCount: processCount.value,
      cpuDeltaTicks: cpuDeltaTicks.value,
      terminalInputCount: terminalInputCount.value,
      uncertainties: uncertainties.value,
    },
  });
}
