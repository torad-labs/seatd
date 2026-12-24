import { readSeen, repliedAt, resultAt } from "./check-events.policy.ts";
import { type Judging, sentOf } from "./check-measure.policy.ts";
import { type AgentStep, stepAfter } from "./check-steps.policy.ts";
import type { SentMessage } from "./check-timeline.types.ts";

/*
 * Whether the agent took a message sent mid-turn into the work it was doing. It reads such a message when the step
 * it is in ends, before its next model step: so the read must come before the agent takes another model step, whether
 * that chooses a call or none, before it gives the turn's reply, and before the turn ends. The first of these the
 * agent went on to without the message fails the question whatever the read's time.
 *
 * The transcript is written in batches at a step's boundary, so its order, never the time, tells whether a model step
 * came before the read. It cannot tell a read in the reply's step from one at the turn's end: an idle agent reads a
 * message it is handed at the turn's end a fraction of a second later. There what the person sees decides: a message
 * the agent took into its turn is answered within that turn, so its reply is shown before the turn's result.
 */

/** Something the agent did that shows it went on: when, and in the person's words. */
interface WentOn {
  readonly at: number;
  readonly what: string;
}

interface Reading {
  /** The step the message was given in, if any. */
  readonly step: AgentStep | undefined;
  readonly given: number;
  readonly read: number | undefined;
  readonly later: SentMessage;
}

/** The model step the agent took after `step`, recorded before its read of the message. */
function nextStep(judging: Judging, input: Reading): WentOn | undefined {
  const { step } = input;
  if (step === undefined) {
    return undefined;
  }
  const { timeline, check } = judging;
  const read = readSeen(timeline, { message: input.later, rule: check.read });
  let beforeRead = timeline;
  if (read !== undefined) {
    beforeRead = timeline.slice(0, timeline.indexOf(read));
  }
  const next = stepAfter(beforeRead, { step, check });
  if (next === undefined) {
    return undefined;
  }
  return {
    at: next.startAt,
    what: `the agent started ${JSON.stringify(next.title)} after its ${JSON.stringify(step.title)} ended`,
  };
}

/** The turn's reply and its end, from the first message on, whichever came first. */
function turnOver(judging: Judging, given: number): WentOn | undefined {
  const { first } = judging.run;
  const firstSent = sentOf(judging.timeline, first);
  if (first === undefined || firstSent === undefined) {
    return undefined;
  }
  const over: WentOn[] = [];
  const replied = repliedAt(judging.timeline, { word: first.reply, after: given });
  if (replied !== undefined) {
    over.push({ at: replied, what: `the agent replied ${first.reply}` });
  }
  const ended = resultAt(judging.timeline, firstSent);
  if (ended !== undefined) {
    over.push({ at: ended, what: "the turn ended" });
  }
  return over.toSorted((one, other) => one.at - other.at).at(0);
}

/** Whether Desktop was shown the later message's reply before the first turn's result: answered within the turn. */
function isAnsweredInTurn(judging: Judging, input: Reading): boolean {
  const answered = repliedAt(judging.timeline, { word: input.later.reply, after: input.given });
  if (answered === undefined) {
    return false;
  }
  const firstSent = sentOf(judging.timeline, judging.run.first);
  if (firstSent === undefined) {
    return false;
  }
  const ended = resultAt(judging.timeline, firstSent);
  return ended === undefined || answered < ended;
}

/**
 * The first thing the agent went on to without a message given at `given` while it was in `step` (or, in none,
 * choosing its next): its next model step after that one, its reply, or the turn's end. Undefined when it went on to none
 * of them before reading the message, or answered it within the turn.
 */
function wentOnWithout(judging: Judging, input: Reading): WentOn | undefined {
  const failing: WentOn[] = [];
  const step = nextStep(judging, input);
  if (step !== undefined) {
    failing.push(step);
  }
  const over = turnOver(judging, input.given);
  if (
    over !== undefined &&
    (input.read === undefined || input.read > over.at) &&
    !isAnsweredInTurn(judging, input)
  ) {
    failing.push(over);
  }
  return failing.toSorted((one, other) => one.at - other.at).at(0);
}

export type { WentOn };
export { wentOnWithout };
