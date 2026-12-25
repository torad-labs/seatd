import type { AgentCheck, ScenarioName } from "./check-data.types.ts";
import { playScenario } from "./check-driver.service.ts";
import { resultAt, sentAt } from "./check-events.policy.ts";
import { unanswered } from "./check-measure.policy.ts";
import { answerQuestion, QUESTIONS } from "./check-questions.policy.ts";
import type { QuestionResult, ScenarioRun } from "./check-result.types.ts";
import { type Driving, sendRequest } from "./check-send.service.ts";
import type { CheckSession } from "./check-session.port.ts";
import { pause, waitFor, waitForQuiet } from "./check-waits.service.ts";

/*
 * One check run over an open translator: open the session as Desktop does, play each scenario in turn in the one
 * agent conversation, and between scenarios let the agent come to rest: its turn ended, every background command it
 * was asked to start, and that was not stopped, has had time to finish, and nothing has moved for a while. A turn that
 * will not end is stopped as Desktop stops one; a session that will not come to rest ends the run, and the scenarios
 * not played are said to be unanswered, never passed. A scenario that does not apply to the agent sent nothing to rest
 * from.
 */

const MS_PER_SECOND = 1000;

interface OpenSession extends CheckSession {
  conversation(): string | undefined;
}

interface RunResult {
  readonly questions: readonly QuestionResult[];
  /** Why the agent could not be run, when no scenario was played. */
  readonly notRun: string | undefined;
  /** What each scenario sent, which a kept run keeps so its questions can be answered again. */
  readonly runs: readonly ScenarioRun[];
}

/** Waits for the agent to come to rest after a scenario; says why it did not, when it did not. */
async function settle(driving: Driving, run: ScenarioRun): Promise<string | undefined> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const lastSent = timeline.findLast((seen) => seen.source === "desktopIn" && seen.record.type === "user");
  const since = lastSent?.at ?? session.now();
  let ended = await waitFor(session, { ms: check.times.scenarioMs, find: () => resultAt(timeline, since) });
  if (ended === undefined) {
    sendRequest(driving, { label: "Stop", request: { subtype: "interrupt" } });
    ended = await waitFor(session, { ms: check.times.stopMs, find: () => resultAt(timeline, since) });
  }
  if (ended === undefined) {
    return `the agent's turn in ${run.name} did not end, even after Stop`;
  }
  let firstSent = session.now();
  if (run.first !== undefined) {
    firstSent = sentAt(timeline, run.first) ?? firstSent;
  }
  const isBackgroundLeft =
    check.scenarios[run.name].prompt.includes("{background}") && run.stopTask === undefined;
  if (isBackgroundLeft) {
    await pause(firstSent + check.backgroundMs - session.now());
  }
  const isQuiet = await waitForQuiet(session, { quietMs: check.times.quietMs, ms: check.times.scenarioMs });
  if (!isQuiet) {
    return `the agent kept working after ${run.name} for ${check.times.scenarioMs / MS_PER_SECOND} s`;
  }
  return undefined;
}

/** Plays the scenarios from `index` on, one after another; stops at the first the agent does not come to rest from. */
async function playFrom(
  driving: Driving,
  input: { readonly names: readonly ScenarioName[]; readonly index: number; readonly runs: ScenarioRun[] },
): Promise<string | undefined> {
  const name = input.names[input.index];
  if (name === undefined) {
    return undefined;
  }
  const run = await playScenario(driving, name);
  if (run.notApplicable !== undefined) {
    input.runs.push(run);
    return await playFrom(driving, { ...input, index: input.index + 1 });
  }
  const problem = await settle(driving, run);
  input.runs.push({ ...run, endAt: driving.session.now() });
  if (problem !== undefined) {
    return problem;
  }
  return await playFrom(driving, { ...input, index: input.index + 1 });
}

function notPlayed(name: ScenarioName, reason: string): QuestionResult {
  const { id, asks } = QUESTIONS[name];
  return {
    id,
    asks,
    verdict: "unanswered",
    measures: [unanswered("not played", { boundMs: 0, note: reason })],
  };
}

/** Runs every scenario in `names` over the open session and answers each question from what was seen. */
async function runScenarios(
  session: OpenSession,
  input: {
    readonly check: AgentCheck;
    readonly names: readonly ScenarioName[];
    readonly runId: string;
    newId(): string;
  },
): Promise<RunResult> {
  const { check } = input;
  const driving: Driving = { session, check, runId: input.runId, newId: input.newId, sent: { count: 0 } };
  sendRequest(driving, { label: "initialize", request: { subtype: "initialize" } });
  const conversation = await waitFor(session, {
    ms: check.times.startMs,
    find: () => session.conversation(),
  });
  if (conversation === undefined) {
    const notRun = `${check.agent} opened no conversation within ${check.times.startMs / MS_PER_SECOND} s`;
    return { questions: [], notRun, runs: [] };
  }
  const runs: ScenarioRun[] = [];
  const stopped = await playFrom(driving, { names: input.names, index: 0, runs });
  const timeline = session.timeline();
  const questions = input.names.map((name) => {
    const run = runs.find((played) => played.name === name);
    if (run === undefined) {
      return notPlayed(name, stopped ?? "not played");
    }
    return answerQuestion(timeline, { check, run });
  });
  return { questions, notRun: undefined, runs };
}

export type { OpenSession, RunResult };
export { runScenarios };
