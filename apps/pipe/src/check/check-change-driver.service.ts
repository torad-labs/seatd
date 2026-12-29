import { sendChange, sendStop, waitForResult } from "./check-change-send.service.ts";
import type { ScenarioName } from "./check-data.types.ts";
import { isEndlessScenario, playEndless } from "./check-endless-driver.service.ts";
import { echoesOf, errorResults, resultsNaming, seenAfter, sentAt } from "./check-events.policy.ts";
import { hasNoOther, nextPick, offeredModels, type Pick } from "./check-model.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import { type BackgroundTask, backgroundTasks, workEnd } from "./check-rows.policy.ts";
import {
  anchorOf,
  type Driving,
  firstOf,
  playFirstTurn,
  runOf,
  sendMessage,
  sendMidTurn,
} from "./check-send.service.ts";
import type { SentMessage } from "./check-timeline.types.ts";
import { pause, waitFor } from "./check-waits.service.ts";

/*
 * Plays the scenarios in which the person changes the model while the agent has work running: a command in the middle
 * of a turn, or, once the turn ended, a command or a subagent in the background. Each sends what Desktop sends for the
 * change and goes on as the person does, with a message, which is held until the work ended and the change was made;
 * one stops the command with Desktop's own request first. The person waits: the card of the change is answered `Wait`,
 * and the one that stays is left open. The scenarios of a command that never ends are played in
 * `check-endless-driver.service.ts`. An agent that offers Desktop the model in force and no other that takes an effort
 * has nothing to change to, so its scenarios do not apply, and nothing is sent. Nor is anything sent for any other
 * list with nothing to pick, which fails them.
 */

type ChangeScenario = Extract<ScenarioName, `change${string}`>;
/** The scenarios that leave work in the background which ends by itself, or by Desktop's stop. */
type BackgroundScenario = "changeBackground" | "changeSubagent" | "changeStopTask";

const CHANGE_SCENARIOS: readonly ScenarioName[] = [
  "changeMidTurn",
  "changeBackground",
  "changeSubagent",
  "changeStopTask",
  "changeEndlessNow",
  "changeEndlessKeep",
  "changeEndlessWait",
];

function isChangeScenario(name: ScenarioName): name is ChangeScenario {
  return CHANGE_SCENARIOS.includes(name);
}

/**
 * Waits for the turn that answers `later` to end: a result that names it, or, where it joined the first message's
 * turn, the first result naming `first` after Desktop was shown `later` as taken in.
 */
async function waitForTurn(
  driving: Driving,
  input: { readonly first: SentMessage; readonly later: SentMessage },
): Promise<void> {
  const { session, check } = driving;
  const timeline = session.timeline();
  await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => {
      const [own] = resultsNaming(timeline, [input.later]);
      const [echo] = echoesOf(timeline, input.later);
      if (own !== undefined || echo === undefined) {
        return own;
      }
      return resultsNaming(seenAfter(timeline, echo), [input.first])[0];
    },
  });
}

/**
 * The change while the turn's own command runs, and a message sent into that turn, answered in a turn of its own or in
 * the first message's.
 */
async function playMidTurnChange(driving: Driving, pick: Pick): Promise<ScenarioRun> {
  const name: ScenarioName = "changeMidTurn";
  const { session, check } = driving;
  const first = firstOf(driving, name);
  const anchor = await anchorOf(driving, { name, first });
  if ("stopped" in anchor) {
    return runOf(driving, { name, first, stopped: anchor.stopped });
  }
  const { anchorAt } = anchor;
  await pause(anchorAt + check.scenarios[name].delayMs - session.now());
  const change = await sendChange(driving, pick);
  const later = await sendMidTurn(driving, check.next);
  await waitForTurn(driving, { first, later });
  return runOf(driving, { name, first, later, change, anchorAt });
}

/**
 * Waits for the agent's word on the end of the work, for as long as it may take from that end. A turn that ended in an
 * error fails the question, or asks nothing: there is nothing more to wait for.
 */
async function waitForWord(
  driving: Driving,
  input: { readonly task: BackgroundTask; readonly later: SentMessage },
): Promise<void> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const endedAt = workEnd(timeline, { ...input, until: session.now() })?.at ?? session.now();
  await waitFor(session, {
    ms: endedAt + check.bounds.broughtUpMs + check.times.sameMomentMs - session.now(),
    find: () => {
      const after = sentAt(timeline, input.later);
      const [failed] = errorResults(timeline, { after, until: session.now() });
      return workEnd(timeline, { ...input, until: session.now() })?.spokenAt ?? failed?.at;
    },
  });
}

/** The change once the turn ended with work in the background, then the next message, or that work's stop first. */
async function playBackgroundChange(
  driving: Driving,
  input: { readonly name: BackgroundScenario; readonly pick: Pick },
): Promise<ScenarioRun> {
  const { name, pick } = input;
  const { session, check } = driving;
  const timeline = session.timeline();
  const { first, stopped } = await playFirstTurn(driving, name);
  if (stopped !== undefined) {
    return runOf(driving, { name, first, stopped });
  }
  const firstSentAt = sentAt(timeline, first) ?? session.now();
  const [task] = backgroundTasks(timeline, { after: firstSentAt, until: session.now() });
  if (task === undefined) {
    return runOf(driving, { name, first, stopped: "Desktop was shown nothing running in the background" });
  }
  const change = await sendChange(driving, pick);
  let stopTask: ScenarioRun["stopTask"];
  if (name === "changeStopTask") {
    stopTask = await sendStop(driving, { task, command: check.backgroundCommand });
  }
  const later = sendMessage(driving, { label: "the next message", words: check.next });
  await waitForResult(driving, [later]);
  if (stopTask === undefined) {
    await waitForWord(driving, { task, later });
  } else {
    // The message after the change is what starts the agent again, and with it whatever that brings back.
    await session.look(check.backgroundCommand);
  }
  return runOf(driving, { name, first, later, change, stopTask });
}

async function playChange(driving: Driving, name: ChangeScenario): Promise<ScenarioRun> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const offered = await waitFor(session, { ms: check.times.startMs, find: () => offeredModels(timeline) });
  if (offered === undefined) {
    return runOf(driving, { name, stopped: "Desktop was never told which models it is offered" });
  }
  const pick = nextPick(timeline, { check, isEffortToo: name === "changeStopTask" });
  if (pick === undefined && hasNoOther(timeline, check)) {
    return runOf(driving, {
      name,
      notApplicable: `${check.agent} offers no other model that takes an effort`,
    });
  }
  if (pick === undefined) {
    const listed = JSON.stringify(offered.map(({ model }) => model));
    const note = `Desktop is offered no other model that takes an effort: its list is ${listed}`;
    return runOf(driving, { name, trouble: { verdict: "failed", note } });
  }
  if (name === "changeMidTurn") {
    return await playMidTurnChange(driving, pick);
  }
  if (isEndlessScenario(name)) {
    return await playEndless(driving, { name, pick });
  }
  return await playBackgroundChange(driving, { name, pick });
}

export { isChangeScenario, playChange };
