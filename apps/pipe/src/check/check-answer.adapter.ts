import { readTextSync } from "../adapters/host-files/check-files.adapter.ts";
import type { AgentChecks } from "./check-data.policy.ts";
import { KEPT_RUNS_FILE, KEPT_TIMELINE_FILE, observationsOf, readKeptRuns } from "./check-kept.policy.ts";
import { answerQuestion } from "./check-questions.policy.ts";
import type { QuestionResult } from "./check-result.types.ts";

/*
 * `seatd-pipe --check --answer KEPT_RUN`: a kept run's questions answered again from its timeline, with the check
 * data in force now, and no agent started. A changed bound or rule is judged against what was once measured.
 */

/** The kept run's questions answered with `checks`, or why they cannot be. */
function answerKeptRun(
  folder: string,
  checks: AgentChecks["checks"],
): { readonly questions: readonly QuestionResult[]; readonly problem: string | undefined } {
  const kept = readKeptRuns(readTextSync(`${folder}/${KEPT_RUNS_FILE}`) ?? "");
  if (kept === undefined) {
    return { questions: [], problem: `${folder}/${KEPT_RUNS_FILE} does not name a harness's scenario runs` };
  }
  const check = Object.values(checks).find((one) => one.harness === kept.harness);
  if (check === undefined) {
    return { questions: [], problem: `no check for ${kept.harness} is in force now` };
  }
  const timeline = observationsOf(readTextSync(`${folder}/${KEPT_TIMELINE_FILE}`) ?? "");
  return { questions: kept.runs.map((run) => answerQuestion(timeline, { check, run })), problem: undefined };
}

export { answerKeptRun };
