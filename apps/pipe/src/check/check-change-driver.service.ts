import { wireObject } from "../acp/acp-json.policy.ts";
import type { ScenarioName } from "./check-data.types.ts";
import { answeredAt, resultAt, sentAt } from "./check-events.policy.ts";
import { nextPick, offeredModels, type Pick } from "./check-model.policy.ts";
import type { ScenarioRun, SentChange } from "./check-result.types.ts";
import { backgroundTasks, broughtUpAt, goneAt } from "./check-rows.policy.ts";
import {
  anchorOf,
  type Driving,
  firstOf,
  NEVER_CAME,
  playFirstTurn,
  runOf,
  seconds,
  sendMessage,
  sendMidTurn,
  sendRequest,
} from "./check-send.service.ts";
import type { SentMessage } from "./check-timeline.types.ts";
import { pause, waitFor } from "./check-waits.service.ts";

/*
 * Plays the scenarios in which the person changes the model while the agent has work running: a command in the middle of
 * a turn, or, once the turn ended, a command or a subagent in the background. Each sends what Desktop sends for the
 * change and goes on as the person does, with a message; one stops the command with Desktop's own request first. An
 * agent that offers Desktop one model has nothing to change to, so its scenarios do not apply, and nothing is sent.
 */

type ChangeScenario = Extract<ScenarioName, `change${string}`>;

const CHANGE_SCENARIOS: readonly ScenarioName[] = [
  "changeMidTurn",
  "changeBackground",
  "changeSubagent",
  "changeStopTask",
];
/** How often the run's processes are looked at while a stopped command goes. */
const LOOK_MS = 250;

function isChangeScenario(name: ScenarioName): name is ChangeScenario {
  return CHANGE_SCENARIOS.includes(name);
}

/** Asks for the change as Desktop does, the model first, and waits as long as the person would for the answers. */
async function sendChange(driving: Driving, pick: Pick): Promise<SentChange> {
  const { session, check } = driving;
  const model = sendRequest(driving, {
    label: "the model change",
    request: { subtype: "set_model", model: pick.model },
  });
  const requests = [model];
  let effort: SentChange["effortRequest"];
  if (pick.effort !== undefined) {
    effort = sendRequest(driving, {
      label: "the effort change",
      request: { subtype: "apply_flag_settings", settings: { effortLevel: pick.effort } },
    });
    requests.push(effort);
  }
  const timeline = session.timeline();
  await waitFor(session, {
    ms: check.bounds.answerMs,
    find: () => requests.every(({ requestId }) => answeredAt(timeline, requestId) !== undefined) || undefined,
  });
  return { ...pick, modelRequest: model, effortRequest: effort };
}

/** Waits for the result of the turn `message` goes in. */
async function waitForResult(driving: Driving, message: SentMessage): Promise<void> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const sent = sentAt(timeline, message) ?? session.now();
  await waitFor(session, { ms: check.times.scenarioMs, find: () => resultAt(timeline, sent) });
}

/** The change while the turn's own command runs, and a message sent into that turn. */
async function playMidTurnChange(driving: Driving, pick: Pick): Promise<ScenarioRun> {
  const name: ScenarioName = "changeMidTurn";
  const { session, check } = driving;
  const first = firstOf(driving, name);
  const anchorAt = await anchorOf(driving, { name, first });
  if (anchorAt === undefined) {
    const stopped = `the agent ${NEVER_CAME.firstCommand} within ${seconds(check.times.scenarioMs)}`;
    return runOf(driving, { name, first, stopped });
  }
  await pause(anchorAt + check.scenarios[name].delayMs - session.now());
  const change = await sendChange(driving, pick);
  const later = await sendMidTurn(driving, check.next);
  await waitForResult(driving, later);
  return runOf(driving, { name, first, later, change, anchorAt });
}

/** Looks at the run's processes until none runs the background command, for as long as a stopped one may take. */
async function lookUntilGone(driving: Driving, stoppedAt: number): Promise<void> {
  const { session, check } = driving;
  await session.look(check.backgroundCommand);
  const isGone = goneAt(session.timeline(), stoppedAt) !== undefined;
  if (isGone || session.now() > stoppedAt + check.bounds.stoppedMs) {
    return;
  }
  await pause(LOOK_MS);
  await lookUntilGone(driving, stoppedAt);
}

/** The change once the turn ended with work in the background, then the next message, or that work's stop first. */
async function playBackgroundChange(
  driving: Driving,
  input: { readonly name: Exclude<ChangeScenario, "changeMidTurn">; readonly pick: Pick },
): Promise<ScenarioRun> {
  const { name, pick } = input;
  const { session, check } = driving;
  const timeline = session.timeline();
  const { first, stopped } = await playFirstTurn(driving, name);
  if (stopped !== undefined) {
    return runOf(driving, { name, first, stopped });
  }
  const after = sentAt(timeline, first) ?? session.now();
  const [task] = backgroundTasks(timeline, { after, until: session.now() });
  if (task === undefined) {
    return runOf(driving, { name, first, stopped: "Desktop was shown nothing running in the background" });
  }
  const change = await sendChange(driving, pick);
  let stopTask: ScenarioRun["stopTask"];
  if (name === "changeStopTask") {
    await session.look(check.backgroundCommand);
    stopTask = sendRequest(driving, {
      label: "the task's stop",
      request: wireObject([
        ["subtype", "stop_task"],
        ["task_id", task.id],
      ]),
    });
    await lookUntilGone(driving, session.now());
  }
  const later = sendMessage(driving, { label: "the next message", words: check.next });
  await waitForResult(driving, later);
  if (stopTask === undefined) {
    await waitFor(session, { ms: check.times.scenarioMs, find: () => broughtUpAt(timeline, task) });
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
  if (pick === undefined) {
    return runOf(driving, { name, notApplicable: `${check.agent} offers no other model to change to` });
  }
  if (name === "changeMidTurn") {
    return await playMidTurnChange(driving, pick);
  }
  return await playBackgroundChange(driving, { name, pick });
}

export { isChangeScenario, playChange };
