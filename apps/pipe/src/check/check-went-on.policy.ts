import { repliedAt, resultAt } from "./check-events.policy.ts";
import { type Judging, sentOf } from "./check-measure.policy.ts";
import { type AgentStep, stepsOf } from "./check-steps.policy.ts";
import type { SentMessage } from "./check-timeline.types.ts";

/*
 * Whether the agent took a message sent mid-turn into the work it was doing. It reads such a message when the step
 * it is in ends, before its next model step: so the read must come before the agent starts a step after that one
 * ended, before it gives the turn's reply, and before the turn ends. The first of these the agent went on to without
 * the message fails the question whatever the read's time.
 *
 * The transcript is written in batches at a step's boundary, so a read seen within `times.sameMomentMs` of the next
 * step's start is that same moment. No such allowance holds against the reply and the turn's end: an idle agent
 * reads a message it is handed at the turn's end a fraction of a second later, so its transcript cannot tell a read
 * in the reply's step from one at the turn's end. There what the person sees decides: a message the agent took
 * into its turn is answered within that turn, so its reply is shown before the turn's result.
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

/** The first step the agent started after `step` ended: its next model step's work. */
function nextStep(judging: Judging, step: AgentStep | undefined): WentOn | undefined {
  const end = step?.endAt;
  if (step === undefined || end === undefined) {
    return undefined;
  }
  const next = stepsOf(judging.timeline).find((later) => later.startAt > end);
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

/** Whether the read came after `moment`, more than `allowMs` past it, or never. */
function isReadAfter(
  read: number | undefined,
  input: { readonly moment: WentOn; readonly allowMs: number },
): boolean {
  return read === undefined || read > input.moment.at + input.allowMs;
}

/**
 * The first thing the agent went on to without a message given at `given` while it was in `step` (or, in none,
 * choosing its next): its next step after that one, its reply, or the turn's end. Undefined when it went on to none
 * of them before reading the message, or answered it within the turn.
 */
function wentOnWithout(judging: Judging, input: Reading): WentOn | undefined {
  const failing: WentOn[] = [];
  const step = nextStep(judging, input.step);
  if (
    step !== undefined &&
    isReadAfter(input.read, { moment: step, allowMs: judging.check.times.sameMomentMs })
  ) {
    failing.push(step);
  }
  const over = turnOver(judging, input.given);
  if (
    over !== undefined &&
    isReadAfter(input.read, { moment: over, allowMs: 0 }) &&
    !isAnsweredInTurn(judging, input)
  ) {
    failing.push(over);
  }
  return failing.toSorted((one, other) => one.at - other.at).at(0);
}

export type { WentOn };
export { wentOnWithout };
