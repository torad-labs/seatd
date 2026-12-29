import {
  answerOn,
  type CardAnswer,
  type CardChoice,
  dropOn,
  heldChoice,
  shownCards,
  withdrawalOf,
} from "./check-card.policy.ts";
import { lookUntilGone, sendChange, sendStop, waitForResult } from "./check-change-send.service.ts";
import type { ScenarioName } from "./check-data.types.ts";
import { messageSent, seenAfter, sentAt } from "./check-events.policy.ts";
import type { Pick } from "./check-model.policy.ts";
import type { ScenarioRun } from "./check-result.types.ts";
import { type BackgroundTask, backgroundTasks, endsOf } from "./check-rows.policy.ts";
import { type Driving, playFirstTurn, runOf, sendMessage } from "./check-send.service.ts";
import type { Observation, SentMessage, SentRequest } from "./check-timeline.types.ts";
import { pause, waitFor } from "./check-waits.service.ts";

/*
 * Plays the scenarios of a model change that meets a command which never ends. The first turn leaves the command in
 * the background; the person picks another model, then sends the next message, which is held; and when the card
 * written for that message comes, they answer it as the scenario says: `Switch now`, `Send with` the model in force,
 * or `Wait`. The card written before the message is left open. What follows the choice is watched for as long as its
 * question asks: the command's processes going and the message's result, the result alone, or, after `Wait`, the
 * check data's `heldMs` in which nothing may move.
 *
 * Each scenario leaves nothing running. Once it is done watching, the check ends what is left as the person can: a
 * change that still waits is dropped, by the last choice of its card, so the session can close, and a command that
 * still runs is stopped with Desktop's stop of its task. That stop is the run's `stopTask`.
 */

type EndlessScenario = Extract<ScenarioName, `changeEndless${string}`>;

/** What the person chooses on the card written for the held message. */
const CHOICES: Readonly<Record<EndlessScenario, CardChoice>> = {
  changeEndlessNow: "switchNow",
  changeEndlessKeep: "sendHeld",
  changeEndlessWait: "wait",
};

function isEndlessScenario(name: ScenarioName): name is EndlessScenario {
  return Object.hasOwn(CHOICES, name);
}

/** The work Desktop was shown in the background since `first` was sent. */
function tasksSince(driving: Driving, first: SentMessage): readonly BackgroundTask[] {
  const { session } = driving;
  const timeline = session.timeline();
  const after = sentAt(timeline, first) ?? session.now();
  return backgroundTasks(timeline, { after, until: session.now() });
}

/** Watches what follows the person's choice, for as long as the scenario's question asks. */
async function watchChoice(
  driving: Driving,
  input: { readonly name: EndlessScenario; readonly later: SentMessage; readonly chosen: CardAnswer },
): Promise<void> {
  const { session, check } = driving;
  const command = check.endlessCommand;
  if (input.name === "changeEndlessWait") {
    await pause(input.chosen.sent.at + check.times.heldMs - session.now());
    await session.look(command);
    return;
  }
  if (input.name === "changeEndlessNow") {
    await lookUntilGone(driving, { command, after: input.chosen.sent });
  }
  await waitForResult(driving, [input.later]);
  await session.look(command);
}

/** The change, the message held behind it, and the person's choice on the card written for it. */
async function playChoice(
  driving: Driving,
  input: { readonly name: EndlessScenario; readonly pick: Pick; readonly first: SentMessage },
): Promise<Partial<ScenarioRun>> {
  const { name, pick, first } = input;
  const { session, check } = driving;
  if (tasksSince(driving, first).length === 0) {
    return { stopped: "Desktop was shown nothing running in the background" };
  }
  await session.look(check.endlessCommand);
  session.decide(CHOICES[name]);
  const change = await sendChange(driving, pick);
  const later = sendMessage(driving, { label: "the next message", words: check.next });
  const chosen = await waitFor(session, {
    ms: check.bounds.answerMs + check.times.sameMomentMs,
    find: () => heldChoice(session.timeline(), later),
  });
  if (chosen !== undefined) {
    await watchChoice(driving, { name, later, chosen });
  }
  return { later, change };
}

/**
 * Ends what the scenario left since `first`, as the person can: drops a change whose card is open, and stops the
 * command when Desktop was told no end of it. Answers that stop, when one was sent.
 */
async function endLeft(driving: Driving, first: SentMessage): Promise<SentRequest | undefined> {
  const { session, check } = driving;
  const timeline = session.timeline();
  session.decide(undefined);
  const sent = messageSent(timeline, first);
  let since: readonly Observation[] = [];
  if (sent !== undefined) {
    since = seenAfter(timeline, sent);
  }
  const open = shownCards(since).findLast(
    (card) => answerOn(since, card) === undefined && withdrawalOf(since, card) === undefined,
  );
  if (open !== undefined) {
    session.write(dropOn(open));
  }
  const [task] = tasksSince(driving, first);
  if (task === undefined || endsOf(timeline, task).length > 0) {
    return undefined;
  }
  return await sendStop(driving, { task, command: check.endlessCommand });
}

/** One scenario of a command that never ends: its first turn, what the person does, and the end of what it left. */
async function playEndless(
  driving: Driving,
  input: { readonly name: EndlessScenario; readonly pick: Pick },
): Promise<ScenarioRun> {
  const { name } = input;
  const { first, stopped } = await playFirstTurn(driving, name);
  let played: Partial<ScenarioRun> = { stopped };
  if (stopped === undefined) {
    played = await playChoice(driving, { ...input, first });
  }
  const stopTask = await endLeft(driving, first);
  return runOf(driving, { name, first, ...played, stopTask });
}

export { isEndlessScenario, playEndless };
