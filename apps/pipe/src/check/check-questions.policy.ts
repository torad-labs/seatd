import type { AgentCheck, ScenarioName } from "./check-data.types.ts";
import { answeredAt, givenAt, readAt, repliedAt, resultAt, sentAt } from "./check-events.policy.ts";
import type { Measure, QuestionId, QuestionResult, ScenarioRun, Verdict } from "./check-result.types.ts";
import type { Observation, SentMessage, SentRequest } from "./check-timeline.types.ts";
import { waitingBehind } from "./check-waiting.policy.ts";

/*
 * The person's questions, answered from a run's timeline. Each question is asked of one scenario, and passes when
 * every measure it is held to came in within its bound. A measure whose end was never seen fails once the check
 * watched past its bound, with what the message was waiting behind at the moment the bound ran out. A question the
 * agent gave no chance to ask (it never started the command, or never replied) is unanswered, not passed.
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
  sendNow: {
    id: "send-now",
    asks: "Is Send now on a message already handed over answered at once, and is a later message given to the agent without waiting for the turn to end?",
  },
};

interface Judging {
  readonly timeline: readonly Observation[];
  readonly check: AgentCheck;
  readonly run: ScenarioRun;
  readonly messages: readonly SentMessage[];
}

function sentOf(timeline: readonly Observation[], message: SentMessage | undefined): number | undefined {
  if (message === undefined) {
    return undefined;
  }
  return sentAt(timeline, message);
}

function verdictOf(verdicts: readonly Verdict[]): Verdict {
  if (verdicts.includes("failed")) {
    return "failed";
  }
  if (verdicts.includes("unanswered")) {
    return "unanswered";
  }
  return "passed";
}

function unanswered(name: string, input: { readonly boundMs: number; readonly note: string }): Measure {
  return {
    name,
    ms: undefined,
    isEndSeen: false,
    boundMs: input.boundMs,
    verdict: "unanswered",
    note: input.note,
    waitingBehind: [],
  };
}

/** A measure from `start` to `end` against `boundMs`; an end never seen fails once the watch ran past the bound. */
function measured(
  judging: Judging,
  span: {
    readonly name: string;
    readonly start: number;
    readonly end: number | undefined;
    readonly boundMs: number;
  },
): Measure {
  const ms = (span.end ?? judging.run.endAt) - span.start;
  if (span.end === undefined && ms < span.boundMs) {
    return unanswered(span.name, {
      boundMs: span.boundMs,
      note: "the check stopped watching before its bound",
    });
  }
  const isLate = span.end === undefined || ms > span.boundMs;
  let behind: readonly string[] = [];
  let verdict: Verdict = "passed";
  if (isLate) {
    verdict = "failed";
    behind = waitingBehind(judging.timeline, { at: span.start + span.boundMs, messages: judging.messages });
  }
  return {
    name: span.name,
    ms,
    isEndSeen: span.end !== undefined,
    boundMs: span.boundMs,
    verdict,
    note: undefined,
    waitingBehind: behind,
  };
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
    return unanswered(name, { boundMs, note: `the agent never replied ${first.reply}` });
  }
  return measured(judging, { name, start: replied, end: resultAt(judging.timeline, replied), boundMs });
}

/** From Desktop sending the later message to the agent being given it, and to the agent reading it. */
function laterMessage(judging: Judging, later: SentMessage | undefined): readonly Measure[] {
  const { bounds } = judging.check;
  const sent = sentOf(judging.timeline, later);
  if (later === undefined || sent === undefined) {
    const note = judging.run.stopped ?? "the later message was never sent";
    return [
      unanswered("given to the agent", { boundMs: bounds.givenMs, note }),
      unanswered("read by the agent", { boundMs: bounds.readMs, note }),
    ];
  }
  return [
    measured(judging, {
      name: "given to the agent",
      start: sent,
      end: givenAt(judging.timeline, later),
      boundMs: bounds.givenMs,
    }),
    measured(judging, {
      name: "read by the agent",
      start: sent,
      end: readAt(judging.timeline, { message: later, rule: judging.check.read }),
      boundMs: bounds.readMs,
    }),
  ];
}

/** From Desktop's Send now to its answer. */
function sendNowAnswer(judging: Judging, request: SentRequest | undefined): Measure {
  const boundMs = judging.check.bounds.answerMs;
  const name = "Send now answered";
  if (request === undefined) {
    return unanswered(name, { boundMs, note: judging.run.stopped ?? "Send now was never sent" });
  }
  const sent = judging.timeline.find(
    (seen) => seen.source === "desktopIn" && seen.record.request_id === request.requestId,
  )?.at;
  if (sent === undefined) {
    return unanswered(name, { boundMs, note: judging.run.stopped ?? "Send now was never sent" });
  }
  return measured(judging, {
    name,
    start: sent,
    end: answeredAt(judging.timeline, request.requestId),
    boundMs,
  });
}

const TURN_OVER_NOTE = "the agent had finished its turn before the later message was sent";

/**
 * Whether the first message's turn had already ended when the later message was sent, so a mid-turn question asks
 * nothing: the agent finished before the moment the scenario waits for.
 */
function isTurnOverFirst(judging: Judging): boolean {
  const { first, later } = judging.run;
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
  return laterMessage(judging, judging.run.later);
}

function sendNowMeasures(judging: Judging): readonly Measure[] {
  if (isTurnOverFirst(judging)) {
    return midTurnMeasures(judging);
  }
  const { run } = judging;
  return [sendNowAnswer(judging, run.sendNow), ...laterMessage(judging, run.later).slice(0, 1)];
}

/** What each scenario's question is held to. */
const MEASURES: Readonly<Record<ScenarioName, (judging: Judging) => readonly Measure[]>> = {
  replyEndsTurn: (judging: Judging): readonly Measure[] => [
    turnEnd(judging, judging.run.first),
    ...laterMessage(judging, judging.run.later),
  ],
  parallelCommands: (judging: Judging): readonly Measure[] => [turnEnd(judging, judging.run.first)],
  midTurnForeground: midTurnMeasures,
  midTurnBackground: midTurnMeasures,
  midTurnWaiting: midTurnMeasures,
  sendNow: sendNowMeasures,
};

/** The question a scenario run asks, answered from the timeline. */
function answerQuestion(
  timeline: readonly Observation[],
  input: { readonly check: AgentCheck; readonly run: ScenarioRun },
): QuestionResult {
  const { run } = input;
  const messages = [run.first, run.steered, run.later].filter(
    (message): message is SentMessage => message !== undefined,
  );
  const measures = MEASURES[run.name]({ timeline, check: input.check, run, messages });
  const { id, asks } = QUESTIONS[run.name];
  return { id, asks, verdict: verdictOf(measures.map((measure) => measure.verdict)), measures };
}

export { answerQuestion, QUESTIONS, verdictOf };
