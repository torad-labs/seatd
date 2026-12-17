import { repliedAt, resultAt } from "./check-events.policy.ts";
import { type Judging, sentOf } from "./check-measure.policy.ts";
import { type AgentStep, stepsOf } from "./check-steps.policy.ts";

/*
 * Whether the agent took a message sent mid-turn into the work it was doing. It reads such a message when the step
 * it is in ends, before its next model step: so the read must come before the agent starts a step after that one
 * ended, before it gives the turn's reply, and before the turn ends. The first of these to come before the read is
 * what the agent went on to without the message, and fails the question whatever the read's time.
 */

/** Something the agent did that shows it went on: when, and in the person's words. */
interface WentOn {
  readonly at: number;
  readonly what: string;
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

/** The turn's reply and its end, from the first message on. */
function turnOver(judging: Judging, given: number): readonly WentOn[] {
  const { first } = judging.run;
  const firstSent = sentOf(judging.timeline, first);
  if (first === undefined || firstSent === undefined) {
    return [];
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
  return over;
}

/**
 * The first thing the agent went on to without a message given at `given` while it was in `step` (or, in none,
 * choosing its next): its next step after that one, its reply, or the turn's end. Undefined when it did none.
 */
function wentOnAt(
  judging: Judging,
  input: { readonly step: AgentStep | undefined; readonly given: number },
): WentOn | undefined {
  const moments = [nextStep(judging, input.step), ...turnOver(judging, input.given)].filter(
    (moment): moment is WentOn => moment !== undefined,
  );
  return moments.toSorted((one, other) => one.at - other.at).at(0);
}

export type { WentOn };
export { wentOnAt };
