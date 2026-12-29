import { wireObject } from "../acp/acp-json.policy.ts";
import { shownCards } from "./check-card.policy.ts";
import { answeredAt, requestSent, resultsNaming, seenAfter } from "./check-events.policy.ts";
import type { Pick } from "./check-model.policy.ts";
import type { SentChange } from "./check-result.types.ts";
import { type BackgroundTask, goneAt } from "./check-rows.policy.ts";
import { type Driving, sendRequest } from "./check-send.service.ts";
import type { Observation, SentMessage, SentRequest } from "./check-timeline.types.ts";
import { pause, waitFor } from "./check-waits.service.ts";

/*
 * What the scenarios of a model change send and wait for alike: Desktop's requests for the change, the stop of a task
 * in the background, the looks at the run's processes while a command goes, and the wait for a message's result.
 */

/** How often the run's processes are looked at while a command goes. */
const LOOK_MS = 250;

/**
 * Asks for the change as Desktop does, the model first, and waits as long as the person would to see it taken, or
 * shown as waiting on its card.
 */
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
  const asked = requestSent(timeline, model);
  await waitFor(session, {
    ms: check.bounds.answerMs,
    find: () => {
      const isTaken = requests.every(({ requestId }) => answeredAt(timeline, requestId) !== undefined);
      const isShown = asked !== undefined && shownCards(seenAfter(timeline, asked)).length > 0;
      return isTaken || isShown || undefined;
    },
  });
  return { ...pick, modelRequest: model, effortRequest: effort };
}

/** Waits for the result that names one of the messages. */
async function waitForResult(driving: Driving, messages: readonly SentMessage[]): Promise<void> {
  const { session, check } = driving;
  await waitFor(session, {
    ms: check.times.scenarioMs,
    find: () => resultsNaming(session.timeline(), messages)[0],
  });
}

/**
 * Looks at the run's processes until none runs `command`, by a look taken after `after`, for as long as a stopped
 * command may take from then.
 */
async function lookUntilGone(
  driving: Driving,
  input: { readonly command: string; readonly after: Observation },
): Promise<void> {
  const { session, check } = driving;
  await session.look(input.command);
  const isGone = goneAt(seenAfter(session.timeline(), input.after)) !== undefined;
  if (isGone || session.now() > input.after.at + check.bounds.stoppedMs) {
    return;
  }
  await pause(LOOK_MS);
  await lookUntilGone(driving, input);
}

/** Stops the task as Desktop does, looking at the run's processes for its `command` before and until they are gone. */
async function sendStop(
  driving: Driving,
  input: { readonly task: BackgroundTask; readonly command: string },
): Promise<SentRequest> {
  const { session } = driving;
  await session.look(input.command);
  const request = sendRequest(driving, {
    label: "the task's stop",
    request: wireObject([
      ["subtype", "stop_task"],
      ["task_id", input.task.id],
    ]),
  });
  const sent = requestSent(session.timeline(), request);
  if (sent !== undefined) {
    await lookUntilGone(driving, { command: input.command, after: sent });
  }
  return request;
}

export { lookUntilGone, sendChange, sendStop, waitForResult };
