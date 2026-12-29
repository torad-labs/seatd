import { given, readStep, stepEnded, stepStarted } from "./_check-agy-records.ts";
import {
  answered,
  asked,
  BEFORE,
  CHECK,
  cardAnswered,
  carded,
  delegated,
  echoed,
  FIRST,
  LATER,
  looked,
  offered,
  PICKED,
  PICKED_SHOWN,
  readAndAnswered,
  STEP,
  sent,
  shown,
  taskEnded,
  taskFrame,
  taskStarted,
  withdrawn,
} from "./_check-change-frames.ts";
import {
  AT,
  type ChangeName,
  COMMAND,
  EFFORT,
  ENDLESS,
  MODEL,
  RAN_BEFORE,
  RAN_PICKED,
  STOP,
  timesOf,
} from "./_check-change-times.ts";
import { desktopResult } from "./_check-interaction-witness.ts";
import type { CardChoice } from "./check-card.policy.ts";
import { answerQuestion } from "./check-questions.policy.ts";
import type { QuestionResult, SentChange } from "./check-result.types.ts";
import { NOTHING_SENT } from "./check-send.service.ts";
import type { Observation, SentRequest } from "./check-timeline.types.ts";

/*
 * A run in which the person changes the model while the agent has work running, for the tests of how it is judged
 * (`check-change.policy.test.ts`): what each scenario sees of a build that works, in named parts a test can break.
 * When each thing is seen is in `_check-change-times.ts`.
 */

/** What the translator answers a change with that the person dropped. */
const CANCELLED = "The pending setting was cancelled. The current setting was kept.";
/** The change of every scenario but the one that asks for an effort with it, as its card names it. */
const MODEL_ONLY: readonly string[] = [`model ${PICKED_SHOWN}`];

/** The parts of a run that works, by name. */
type Parts = Readonly<Record<string, readonly Observation[]>>;

/**
 * The card of the change, and what a person of `choice` does with it: with none they wait, and the card that stays is
 * sent; with one they leave it, as it was not written for a message.
 */
function carding(choice: CardChoice | undefined, changes = MODEL_ONLY): Parts {
  const card = carded(AT.card, { id: "c-change", changes, held: 0, isWaiting: false });
  const answer = cardAnswered(AT.wait, card, choice);
  if (answer.length === 0) {
    return { card: [card], stays: [] };
  }
  const stays = carded(AT.stays, { id: "c-stays", changes, held: 0, isWaiting: true });
  return { card: [card, ...answer], stays: [stays] };
}

/** What every scenario sees: the change asked for and answered, and the message after it, answered as picked. */
function taken(name: ChangeName): Parts {
  const at = timesOf(name);
  return {
    opening: [offered(), sent(AT.first, FIRST)],
    firstRead: [readStep(AT.first, { message: FIRST, datedAt: AT.first })],
    firstEcho: [echoed(AT.first, FIRST)],
    change: [asked(AT.change, MODEL)],
    ...carding(undefined),
    later: [sent(at.later, LATER)],
    made: [answered(at.made, MODEL)],
    given: given(at.given, LATER),
    model: readAndAnswered(at, RAN_PICKED),
    laterEcho: [echoed(at.read, LATER)],
    reply: [shown(at.pong, LATER.reply)],
    result: [desktopResult(at.pong, { uuid: LATER.uuid })],
  };
}

/**
 * The change is answered once the turn's command ended, the agent started on the model picked goes on in the first
 * message's turn, and the message sent into it is answered there: the reply to the first is shown after the answer,
 * and the one result names the first.
 */
const MID_TURN: Parts = {
  ...taken("changeMidTurn"),
  command: [stepStarted(AT.started, COMMAND), stepEnded(AT.commandEnded, COMMAND)],
  finished: [
    taskFrame(AT.commandEnded, "task_notification", {
      status: "completed",
      summary: `Command output:\n${FIRST.marker}`,
    }),
  ],
  firstReply: [shown(timesOf("changeMidTurn").read, FIRST.reply)],
  result: [desktopResult(timesOf("changeMidTurn").pong, { uuid: FIRST.uuid })],
};
/** The same where the first message's turn ends before the change is answered, and the later message has its own. */
const OWN_TURNS: Parts = {
  firstReply: [shown(AT.firstDone, FIRST.reply, BEFORE)],
  firstResult: [desktopResult(AT.turnEnded, { uuid: FIRST.uuid })],
  result: [desktopResult(timesOf("changeMidTurn").pong, { uuid: LATER.uuid })],
};

/** The first turn ends with work left in the background; its result comes before everything of the change. */
function background(name: ChangeName): Parts {
  return {
    started: [taskStarted(AT.started)],
    firstReply: [shown(AT.replied, FIRST.reply, BEFORE)],
    firstResult: [desktopResult(AT.replied, { uuid: FIRST.uuid })],
    ...taken(name),
  };
}

/** The work ends by itself; the agent speaks of it in a turn of its own, and the change is made once that ended. */
function endedByItself(name: ChangeName): Parts {
  return {
    ...background(name),
    ended: [taskEnded(AT.ended, "completed")],
    spoken: [shown(AT.spoken, "It has finished.", BEFORE)],
    woke: [desktopResult(AT.woke, { uuid: undefined })],
  };
}

/** The step that started `command` in the background. */
function launched(command: string): readonly Observation[] {
  return [stepStarted(AT.started, { index: STEP.command, command })];
}

function stopped(): Parts {
  const at = timesOf("changeStopTask");
  return {
    ...background("changeStopTask"),
    command: launched(CHECK.backgroundCommand),
    change: [asked(AT.change, MODEL), asked(AT.change, EFFORT)],
    ...carding(undefined, [`model ${PICKED_SHOWN}`, "effort high"]),
    made: [answered(at.made, MODEL), answered(at.made, EFFORT)],
    look: [looked(AT.stopLook, 1)],
    stop: [asked(AT.stop, STOP), answered(AT.stop, STOP)],
    ended: [taskEnded(AT.stop, "stopped")],
    gone: [looked(AT.stopGone, 0)],
    lookAgain: [looked(at.looked, 0)],
  };
}

/**
 * A command that never ends is left in the background, the change's card is left open, and the card written for the
 * message sent next is answered as a person of `choice` does.
 */
function endless(name: ChangeName, choice: CardChoice): Parts {
  const heldCard = carded(AT.heldCard, { id: "c-held", changes: MODEL_ONLY, held: 1, isWaiting: false });
  return {
    ...background(name),
    command: launched(ENDLESS),
    look: [looked(AT.look, 1, ENDLESS)],
    ...carding(choice),
    heldCard: [withdrawn(AT.heldCard, "c-change"), heldCard],
    choice: cardAnswered(AT.choice, heldCard, choice),
  };
}

/** The change dropped, the message answered by the model in force, and the check's own stop of the command after. */
function keptModel(name: ChangeName): Parts {
  const at = timesOf(name);
  return {
    made: [answered(at.made, MODEL, CANCELLED)],
    model: readAndAnswered(at, RAN_BEFORE),
    reply: [shown(at.pong, LATER.reply, BEFORE)],
    lookAgain: [looked(at.looked, 1, ENDLESS)],
    ownStop: [
      asked(at.stopped, STOP),
      answered(at.stopped, STOP),
      taskEnded(at.stopped, "stopped"),
      looked(at.gone, 0, ENDLESS),
    ],
  };
}

/** After `Wait` the card that stays is sent, nothing moves for the hold, and the check then drops the change. */
function waiting(): Parts {
  const stays = carded(AT.staysHeld, { id: "c-held-stays", changes: MODEL_ONLY, held: 1, isWaiting: true });
  return {
    ...endless("changeEndlessWait", "wait"),
    stays: [stays],
    hold: [looked(AT.held, 1, ENDLESS)],
    dropped: cardAnswered(AT.dropped, stays, "sendHeld"),
    ...keptModel("changeEndlessWait"),
  };
}

const WORKS: Readonly<Record<ChangeName, Parts>> = {
  changeMidTurn: MID_TURN,
  changeBackground: {
    ...endedByItself("changeBackground"),
    command: launched(`${CHECK.backgroundCommand} && echo ${FIRST.marker}`),
  },
  changeSubagent: { ...endedByItself("changeSubagent"), delegated: [delegated(AT.look, "sub-1")] },
  changeStopTask: stopped(),
  changeEndlessNow: {
    ...endless("changeEndlessNow", "switchNow"),
    ended: [taskEnded(AT.gone, "stopped")],
    gone: [looked(AT.gone, 0, ENDLESS)],
    lookAgain: [looked(timesOf("changeEndlessNow").looked, 0, ENDLESS)],
  },
  changeEndlessKeep: {
    ...endless("changeEndlessKeep", "sendHeld"),
    ...keptModel("changeEndlessKeep"),
  },
  changeEndlessWait: waiting(),
};
/** The scenarios in which the change is made, and the model picked answers the message sent after it. */
const MADE: readonly ChangeName[] = [
  "changeMidTurn",
  "changeBackground",
  "changeSubagent",
  "changeStopTask",
  "changeEndlessNow",
];
/** The scenarios the check ends with a stop of its own, or whose question is about Desktop's stop. */
const STOPS: readonly ChangeName[] = ["changeStopTask", "changeEndlessKeep", "changeEndlessWait"];

/** The question of `name` asked of a run that works but for the parts in `broken`. */
function answerOf(name: ChangeName, broken: Parts = {}): QuestionResult {
  const timeline = Object.values({ ...WORKS[name], ...broken })
    .flat()
    .toSorted((one, other) => one.at - other.at);
  let change: SentChange = {
    model: PICKED,
    effort: undefined,
    modelRequest: MODEL,
    effortRequest: undefined,
  };
  let stopTask: SentRequest | undefined;
  if (name === "changeStopTask") {
    change = { ...change, effort: "high", effortRequest: EFFORT };
  }
  if (STOPS.includes(name)) {
    stopTask = STOP;
  }
  const run = { ...NOTHING_SENT, name, first: FIRST, later: LATER, change, stopTask, endAt: AT.end };
  return answerQuestion(timeline, { check: CHECK, run });
}

export { answerOf, MADE, OWN_TURNS };
