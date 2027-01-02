import type { AgentCheck } from "./check-data.types.ts";
import { errorResults, resultWords, sentAt } from "./check-events.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The agent's account running out of quota part way. Then the agent refuses its turns, whatever seatd does, so a
 * scenario it happened in says nothing of seatd: its question is unanswered, in the agent's own words, which say when
 * the quota is back. What those words hold is the check data's (`outOfQuota`).
 */

/** Why the scenario asks nothing, when an error result of it says the agent is out of quota. */
function outOfQuotaIn(
  timeline: readonly Observation[],
  { check, run }: { readonly check: AgentCheck; readonly run: ScenarioRun },
): string | undefined {
  if (run.first === undefined) {
    return undefined;
  }
  const after = sentAt(timeline, run.first);
  const said = errorResults(timeline, { after, until: run.endAt })
    .map(({ record }) => resultWords(record))
    .find((words) => words.includes(check.outOfQuota));
  if (said === undefined) {
    return undefined;
  }
  return `${check.agent} is out of quota: ${JSON.stringify(said)}`;
}

export { outOfQuotaIn };
