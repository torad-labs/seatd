import { wireObject } from "../acp/acp-json.policy.ts";
import { isChangeScenario, playChange } from "./check-change-driver.service.ts";
import type { ScenarioName } from "./check-data.types.ts";
import { echoAt, givenAt, readAt } from "./check-events.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import {
  anchorOf,
  type Driving,
  firstOf,
  playFirstTurn,
  runOf,
  sendMessage,
  sendMidTurn,
  sendRequest,
  WAITING_LEAD_MS,
} from "./check-send.service.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";
import { pause, waitFor } from "./check-waits.service.ts";

/*
 * Plays one scenario as Desktop: sends the agent check's words, waits for the moment the person's question is about,
 * and sends what the person would send then, as Desktop sends it. It measures nothing itself; the questions are
 * answered afterwards from the timeline (`check-questions.policy.ts`).
 */

/** What the first message held is called, in each scenario that holds messages. */
const HELD_LABEL = { heldAtStop: "the first held message", exitHolding: "the held message" } as const;

/** A turn that should end at the reply: the first message, its reply and result, and for one, a next message. */
async function playReplyTurn(driving: Driving, name: ScenarioName): Promise<ScenarioRun> {
  const { session, check } = driving;
  const { first, stopped } = await playFirstTurn(driving, name);
  if (name !== "replyEndsTurn" || stopped !== undefined) {
    return runOf(driving, { name, first, stopped });
  }
  const later = sendMessage(driving, { label: "the next message", words: check.next });
  await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => readAt(session.timeline(), { message: later, rule: check.read }),
  });
  return runOf(driving, { name, first, later });
}

/** A message sent while the agent works: after its first command, or its background one, and a pause. */
async function playMidTurn(driving: Driving, name: ScenarioName): Promise<ScenarioRun> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const first = firstOf(driving, name);
  const anchor = await anchorOf(driving, { name, first });
  if ("stopped" in anchor) {
    return runOf(driving, { name, first, stopped: anchor.stopped });
  }
  const { anchorAt } = anchor;
  await pause(anchorAt + check.scenarios[name].delayMs - session.now());
  const later = await sendMidTurn(driving, check.next);
  const read = await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => {
      if (givenAt(timeline, later) === undefined) {
        return;
      }
      return readAt(timeline, { message: later, rule: check.read });
    },
  });
  if (read !== undefined) {
    // Desktop is shown the message as taken in at the read: watched past it for as long as that may take.
    const echoWaitMs = check.bounds.echoMs + check.times.sameMomentMs;
    await waitFor(session, { ms: echoWaitMs, find: () => echoAt(timeline, later) });
  }
  return runOf(driving, { name, first, later, anchorAt });
}

/**
 * A message steered in, Send now on it once the agent was given it, then a later message: the order the person's
 * incident took. Send now on a message the agent was given and has not read takes it back and stops the turn, and
 * the message opens the next one, so the later message is sent while that turn runs. Which turn it met, if any, is
 * the driver witness's to say (`check-questions.policy.ts`).
 */
async function playSendNow(driving: Driving): Promise<ScenarioRun> {
  const name: ScenarioName = "sendNow";
  const { session, check } = driving;
  const timeline = session.timeline();
  const first = firstOf(driving, name);
  const anchor = await anchorOf(driving, { name, first });
  if ("stopped" in anchor) {
    return runOf(driving, { name, first, stopped: anchor.stopped });
  }
  const { anchorAt } = anchor;
  await pause(anchorAt + check.scenarios.sendNow.delayMs - session.now());
  const steered = sendMessage(driving, {
    label: "the steered message",
    words: check.steer,
    priority: "next",
  });
  await waitFor(session, { ms: check.bounds.givenMs, find: () => givenAt(timeline, steered) });
  const sendNow = sendRequest(driving, {
    label: "Send now",
    request: wireObject([
      ["subtype", "update_queued_message"],
      ["message_uuid", steered.uuid],
      ["priority", "now"],
    ]),
  });
  await pause(check.scenarios.sendNow.holdMs);
  const later = await sendMidTurn(driving, check.next);
  await waitFor(session, { ms: check.times.scenarioMs, find: () => givenAt(timeline, later) });
  return runOf(driving, { name, first, steered, later, sendNow, anchorAt });
}

/**
 * Messages sent while the agent thinks, each asking it to run a command of its own, then, before it reads them, what
 * the person's own case took: Stop with two held (`heldAtStop`), or the agent ending with one held (`exitHolding`).
 * The check waits for the result of the turn they make.
 */
async function playHeld(driving: Driving, name: "heldAtStop" | "exitHolding"): Promise<ScenarioRun> {
  const { session, check } = driving;
  const timeline = session.timeline();
  const first = firstOf(driving, name);
  const anchor = await anchorOf(driving, { name, first });
  if ("stopped" in anchor) {
    return runOf(driving, { name, first, stopped: anchor.stopped });
  }
  const { anchorAt } = anchor;
  await pause(anchorAt + check.scenarios[name].delayMs - session.now());
  sendRequest(driving, {
    label: "message waiting",
    request: { subtype: "set_message_waiting", waiting: true },
  });
  await pause(WAITING_LEAD_MS);
  const steered = sendMessage(driving, { label: HELD_LABEL[name], words: check.act });
  let later: SentMessage | undefined;
  if (name === "heldAtStop") {
    later = sendMessage(driving, { label: "the second held message", words: check.act });
  }
  await pause(check.scenarios[name].holdMs);
  if (name === "heldAtStop") {
    sendRequest(driving, { label: "Stop", request: { subtype: "interrupt" } });
  } else {
    const ended = session.endAgent();
    if (ended !== "sent") {
      return runOf(driving, { name, first, steered, anchorAt, stopped: `the agent was not ended: ${ended}` });
    }
  }
  const isResultOf = (seen: Observation): boolean =>
    seen.source === "desktopOut" &&
    seen.record.type === "result" &&
    seen.record.user_message_uuid === steered.uuid;
  await waitFor(session, { ms: check.times.scenarioMs, find: () => timeline.find(isResultOf)?.at });
  return runOf(driving, { name, first, steered, later, anchorAt });
}

function playScenario(driving: Driving, name: ScenarioName): Promise<ScenarioRun> {
  if (name === "replyEndsTurn" || name === "parallelCommands" || name === "startsSession") {
    return playReplyTurn(driving, name);
  }
  if (name === "sendNow") {
    return playSendNow(driving);
  }
  if (name === "heldAtStop" || name === "exitHolding") {
    return playHeld(driving, name);
  }
  if (isChangeScenario(name)) {
    return playChange(driving, name);
  }
  return playMidTurn(driving, name);
}

export { playScenario };
