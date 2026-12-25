import { counted, type Judging } from "./check-measure.policy.ts";
import type { Measure } from "./check-result.types.ts";
import { shownText } from "./check-rows.policy.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/* Whether the messages of one turn got one result, as Desktop is told it, with the agent's answer shown before it. */

function namedResults(
  timeline: readonly Observation[],
  messages: readonly SentMessage[],
): readonly Observation[] {
  return timeline.filter(
    (seen) =>
      seen.source === "desktopOut" &&
      seen.record.type === "result" &&
      messages.some((message) => message.uuid === seen.record.user_message_uuid),
  );
}

/** Whether Desktop was shown text of the agent's in the turn `result` ends, after the result before it. */
function isAnswerShown(timeline: readonly Observation[], result: Observation): boolean {
  const before = timeline.findLast(
    (seen) => seen.source === "desktopOut" && seen.record.type === "result" && seen.at < result.at,
  );
  return timeline.some(
    (seen) =>
      seen.source === "desktopOut" &&
      seen.record.type === "assistant" &&
      seen.at > (before?.at ?? Number.NEGATIVE_INFINITY) &&
      seen.at <= result.at &&
      shownText(seen.record).trim() !== "",
  );
}

/**
 * The turn `messages` make ends once: with one result, naming the first of them, not an error, after an answer shown.
 * `noun` is what the report calls one of them.
 */
function oneResult(
  judging: Judging,
  input: {
    readonly name: string;
    readonly noun: string;
    readonly messages: readonly [SentMessage, ...SentMessage[]];
  },
): Measure {
  const { name, noun, messages } = input;
  let named = "naming the first, with its reply";
  if (messages.length === 1) {
    named = "naming it, with its reply";
  }
  const results = namedResults(judging.timeline, messages);
  const [ended] = results;
  const result = ended?.record;
  if (ended === undefined || result === undefined) {
    return counted(name, { verdict: "failed", note: `no result named a ${noun}` });
  }
  if (results.length > 1) {
    return counted(name, { verdict: "failed", note: `${results.length} results named the ${noun}s` });
  }
  if (result.user_message_uuid !== messages[0].uuid) {
    return counted(name, { verdict: "failed", note: `the result named the second ${noun}, not the first` });
  }
  if (result.is_error === true) {
    return counted(name, { verdict: "failed", note: "the result was an error" });
  }
  if (!isAnswerShown(judging.timeline, ended)) {
    return counted(name, { verdict: "failed", note: "Desktop was shown no answer before it" });
  }
  return counted(name, { verdict: "passed", note: named });
}

export { oneResult };
