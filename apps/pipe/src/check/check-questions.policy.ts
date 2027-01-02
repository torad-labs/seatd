import { backgroundChange, stopTaskChange } from "./check-change-background.policy.ts";
import { sentWithModelInForce, switchedNow } from "./check-change-endless.policy.ts";
import { midTurnChange } from "./check-change-mid-turn.policy.ts";
import { waited } from "./check-change-wait.policy.ts";
import { SCENARIO_NAMES } from "./check-data.policy.ts";
import type { AgentCheck, ScenarioName } from "./check-data.types.ts";
import { givenAt, repliedAt, resultAt } from "./check-events.policy.ts";
import { exitHoldingMeasures, heldAtStopMeasures } from "./check-held-stop.policy.ts";
import { firstAnswerMeasure } from "./check-interaction.policy.ts";
import { laterMessage, midTurnLater } from "./check-later.policy.ts";
import {
  answerMeasure,
  counted,
  type Judging,
  judgedVerdictOf,
  measured,
  sentOf,
  unanswered,
} from "./check-measure.policy.ts";
import { outOfQuotaIn } from "./check-quota.policy.ts";
import type { Measure, QuestionId, QuestionResult, ScenarioRun } from "./check-result.types.ts";
import { startsSession } from "./check-starts-session.policy.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";
import { waitingLater } from "./check-waiting-read.policy.ts";

/*
 * The person's questions, answered from a run's timeline. Each question is asked of one scenario, and passes when
 * every measure it is held to came in within its bound (`check-measure.policy.ts`); a time shown for information is
 * not held to one. A question the agent gave no chance to ask (it never started the command, or never replied) is
 * unanswered, not passed; so is one of a scenario in which the agent ran out of quota (`check-quota.policy.ts`).
 */

const QUESTIONS: Readonly<Record<ScenarioName, { readonly id: QuestionId; readonly asks: string }>> = {
  replyEndsTurn: {
    id: "turn-ends-at-reply",
    asks: "After the agent replies with a background command still running, is Desktop told the turn ended, and is the next message read promptly?",
  },
  parallelCommands: {
    id: "parallel-commands",
    asks: "With several commands started in one step, one in the background, does the turn end at the reply?",
  },
  midTurnForeground: {
    id: "mid-turn-foreground",
    asks: "Is a message sent mid-turn given to the agent and read promptly, with no background command?",
  },
  midTurnBackground: {
    id: "mid-turn-background",
    asks: "Is a message sent mid-turn given to the agent and read promptly while a background command runs?",
  },
  midTurnWaiting: {
    id: "mid-turn-waiting",
    asks: "Is a message sent mid-turn given to the agent and read promptly while the agent waits on its background command?",
  },
  midTurnThinking: {
    id: "mid-turn-thinking",
    asks: "Is a message sent while the agent thinks given to it at once, read at its next step, and shown to Desktop only when the agent reads it?",
  },
  sendNow: {
    id: "send-now",
    asks: "Is Send now on a message already handed over answered at once, and is a message sent after it given to the agent in the turn then running, without waiting for that turn to end?",
  },
  heldAtStop: {
    id: "held-at-stop",
    asks: "When the person presses Stop while the agent holds two messages it has not read, does each run once and show once, with one result for both?",
  },
  exitHolding: {
    id: "exit-holding",
    asks: "When the agent ends while it holds a message it has not read, and is started again, does the message run once and show once, with one result for it?",
  },
  changeMidTurn: {
    id: "model-change-mid-turn",
    asks: "When the person picks another model while the turn's command runs, is the change shown as waiting and made once that command ended, does the command run once, and is the message sent next held until then and answered by the new model?",
  },
  changeBackground: {
    id: "model-change-background",
    asks: "When the person picks another model while a background command runs, is the change shown as waiting and made once the command ends, is the next message held until then and answered by the new model, and is the command's end still brought up?",
  },
  changeSubagent: {
    id: "model-change-subagent",
    asks: "The same while a subagent runs.",
  },
  changeStopTask: {
    id: "model-change-stop-task",
    asks: "After the person picks another model and effort while a background command runs, does Desktop's stop end that command, are the changes made once it ended, and does the session answer the next message as the model and effort picked?",
  },
  changeEndlessNow: {
    id: "model-change-endless-now",
    asks: "With a background command that never ends, another model picked and the next message held, does Switch now end the command, make the change and have the new model answer the message?",
  },
  changeEndlessKeep: {
    id: "model-change-endless-keep",
    asks: "The same, when the person sends the held message with the model in force: is the change dropped, the message answered by that model, and the command left running?",
  },
  changeEndlessWait: {
    id: "model-change-endless-wait",
    asks: "The same, when the person waits: a minute on, is the message still held, the change still waiting, the command still running, and the card with the ways past the wait still open?",
  },
  startsSession: {
    id: "starts-session",
    asks: "When the person asks for a session in another folder, does it start on the agent's first call, with no permission card and no second call?",
  },
};

/** Whether the reply that ended the first message's turn was its own turn's, from the driver witness. */
function firstAnswer(judging: Judging): readonly Measure[] {
  const { first } = judging.run;
  if (first === undefined || sentOf(judging.timeline, first) === undefined) {
    return [];
  }
  return [firstAnswerMeasure(judging.timeline, first)];
}

/** From the agent's reply to the first message to Desktop's result. */
function turnEnd(judging: Judging, first: SentMessage | undefined): Measure {
  const boundMs = judging.check.bounds.turnEndMs;
  const name = "turn ended after the reply";
  const sent = sentOf(judging.timeline, first);
  if (first === undefined || sent === undefined) {
    return unanswered(name, { boundMs, note: judging.run.stopped ?? "the first message was never sent" });
  }
  const replied = repliedAt(judging.timeline, { word: first.reply, after: sent });
  if (replied === undefined) {
    return unanswered(name, {
      boundMs,
      note: judging.run.stopped ?? `the agent never replied ${first.reply}`,
    });
  }
  return measured(judging, { name, start: replied, end: resultAt(judging.timeline, replied), boundMs });
}

const TURN_OVER_NOTE = "the agent had finished its turn before the later message was sent";

/**
 * Whether the first message's turn had already ended when the `later` message was sent, so a mid-turn question asks
 * nothing: the agent finished before the moment the scenario waits for.
 */
function isTurnOverFirst(judging: Judging, later: SentMessage | undefined = judging.run.later): boolean {
  const { first } = judging.run;
  const firstSent = sentOf(judging.timeline, first);
  const laterSent = sentOf(judging.timeline, later);
  if (firstSent === undefined || laterSent === undefined) {
    return false;
  }
  const ended = resultAt(judging.timeline, firstSent);
  return ended !== undefined && ended < laterSent;
}

function midTurnMeasures(judging: Judging): readonly Measure[] {
  if (isTurnOverFirst(judging)) {
    return [
      unanswered("given to the agent", { boundMs: judging.check.bounds.givenMs, note: TURN_OVER_NOTE }),
    ];
  }
  return midTurnLater(judging, judging.run.later);
}

/** While the agent thinks: given at once, read at its next step, and shown at the read (`check-waiting-read.policy.ts`). */
function waitingMeasures(judging: Judging): readonly Measure[] {
  if (isTurnOverFirst(judging)) {
    return midTurnMeasures(judging);
  }
  return waitingLater(judging, judging.run.later);
}

/** Send now is pressed on a message the agent was already given: the steered one, within its bound of the send. */
function handedOver(judging: Judging, steered: SentMessage | undefined): Measure {
  const name = "the steered message handed over";
  const boundMs = judging.check.bounds.givenMs;
  const sent = sentOf(judging.timeline, steered);
  if (steered === undefined || sent === undefined) {
    return unanswered(name, { boundMs, note: judging.run.stopped ?? "the steered message was never sent" });
  }
  return measured(judging, { name, start: sent, end: givenAt(judging.timeline, steered), boundMs });
}

/**
 * Whether the driver witness shows no turn open as `later` was sent: its last word on a turn by then is not that one
 * opened. Send now may stop the first message's turn and run the steered message in one of its own, so which turn the
 * later message met is the witness's to say, not the first message's result.
 */
function isNoTurnOpen({ timeline }: Judging, later: SentMessage | undefined): boolean {
  const sent = sentOf(timeline, later);
  if (sent === undefined) {
    return false;
  }
  const last = timeline.findLast(
    ({ at, source, record }) => source === "driver" && record.kind === "turn" && at <= sent,
  );
  return last?.record.status !== "opened";
}

function sendNowMeasures(judging: Judging): readonly Measure[] {
  const { run } = judging;
  const handed = handedOver(judging, run.steered);
  if (isNoTurnOpen(judging, run.later)) {
    const note = "no turn was open when the later message was sent";
    return [handed, unanswered("given to the agent", { boundMs: judging.check.bounds.givenMs, note })];
  }
  return [
    handed,
    answerMeasure(judging, {
      name: "Send now answered",
      request: run.sendNow,
      unsent: "Send now was never sent",
    }),
    ...midTurnLater(judging, run.later).slice(0, 1),
  ];
}

/** Stop while the agent holds messages it has not read (`check-held-stop.policy.ts`). */
function heldMeasures(judging: Judging): readonly Measure[] {
  if (isTurnOverFirst(judging)) {
    return midTurnMeasures(judging);
  }
  return heldAtStopMeasures(judging);
}

/** The agent ended while it holds a message it has not read (`check-held-stop.policy.ts`). */
function exitMeasures(judging: Judging): readonly Measure[] {
  if (isTurnOverFirst(judging, judging.run.steered)) {
    return [
      unanswered("given to the agent", { boundMs: judging.check.bounds.givenMs, note: TURN_OVER_NOTE }),
    ];
  }
  return exitHoldingMeasures(judging);
}

/** What each scenario's question is held to. */
const MEASURES: Readonly<Record<ScenarioName, (judging: Judging) => readonly Measure[]>> = {
  replyEndsTurn: (judging: Judging): readonly Measure[] => [
    turnEnd(judging, judging.run.first),
    ...firstAnswer(judging),
    ...laterMessage(judging, judging.run.later),
  ],
  parallelCommands: (judging: Judging): readonly Measure[] => [
    turnEnd(judging, judging.run.first),
    ...firstAnswer(judging),
  ],
  midTurnForeground: midTurnMeasures,
  midTurnBackground: midTurnMeasures,
  midTurnWaiting: midTurnMeasures,
  midTurnThinking: waitingMeasures,
  sendNow: sendNowMeasures,
  heldAtStop: heldMeasures,
  exitHolding: exitMeasures,
  changeMidTurn: midTurnChange,
  changeBackground: backgroundChange,
  changeSubagent: backgroundChange,
  changeStopTask: stopTaskChange,
  changeEndlessNow: switchedNow,
  changeEndlessKeep: sentWithModelInForce,
  changeEndlessWait: waited,
  startsSession,
};

/** Every question's id, in the order the scenarios are played. */
const ALL_QUESTION_IDS: readonly QuestionId[] = SCENARIO_NAMES.map((name) => QUESTIONS[name].id);

/** The scenarios a run plays: every one, or, asked for some questions by name, only theirs. */
function scenariosAsked(only: readonly QuestionId[] | undefined): readonly ScenarioName[] {
  return SCENARIO_NAMES.filter((name) => only === undefined || only.includes(QUESTIONS[name].id));
}

/** The one line of a question that does not apply to the agent, saying why. */
function notApplicable(why: string): Measure {
  return counted("nothing asked", { verdict: "notApplicable", note: why });
}

/** What went wrong with the session itself, which its question alone may not show. */
function troubleOf({ trouble }: ScenarioRun): readonly Measure[] {
  if (trouble === undefined) {
    return [];
  }
  return [counted("the session", trouble)];
}

/** The question a scenario run asks, answered from the timeline. */
function answerQuestion(
  timeline: readonly Observation[],
  input: { readonly check: AgentCheck; readonly run: ScenarioRun },
): QuestionResult {
  const { run } = input;
  const { id, asks } = QUESTIONS[run.name];
  if (run.notApplicable !== undefined) {
    return { id, asks, verdict: "notApplicable", measures: [notApplicable(run.notApplicable)] };
  }
  const outOfQuota = outOfQuotaIn(timeline, input);
  if (outOfQuota !== undefined) {
    const measures = [counted("nothing asked", { verdict: "unanswered", note: outOfQuota })];
    return { id, asks, verdict: "unanswered", measures };
  }
  const messages = [run.first, run.steered, run.later].filter(
    (message): message is SentMessage => message !== undefined,
  );
  const asked = MEASURES[run.name]({ timeline, check: input.check, run, messages });
  const measures = [...asked, ...troubleOf(run)];
  return { id, asks, verdict: judgedVerdictOf(measures), measures };
}

export { ALL_QUESTION_IDS, answerQuestion, QUESTIONS, scenariosAsked };
