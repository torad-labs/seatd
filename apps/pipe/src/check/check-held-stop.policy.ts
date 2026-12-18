import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { firstSeen, isRuleRecord } from "./check-events.policy.ts";
import { type Judging, sentOf, unanswered } from "./check-measure.policy.ts";
import type { Measure, Verdict } from "./check-result.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * Two messages the person sends while the agent thinks, given to it at once, and a Stop before it reads them. The
 * agent keeps a prompt it took and had not read through a Stop, and reads it with its next prompt without acting on it
 * (agy 1.5.32), so the translator gives both again as one prompt. What is judged is what the person sees come of
 * them, by count and never by time:
 * - each message's command, which holds its marker, was started by the agent exactly once;
 * - Desktop was shown each message as taken in (its echo) exactly once;
 * - the turn they make has one result, naming the first of them, not an error, and Desktop was shown the agent's
 *   answer in it: text it streamed after the result before (a result carries no text of its own).
 * Counts are taken over the whole run, so a command the agent ran twice, or an echo shown twice, is seen however late.
 * A Stop the agent had read the messages before asks nothing.
 *
 * Not yet run as part of `--check` on a real agent: it was written from the session model and from two real runs of
 * the translator outside the check, and its first real run is owed.
 *
 * The same is asked of one message held as the agent ends, killed as a person's kill ends it (`exitHolding`): the
 * translator starts the agent again on the conversation and gives it the message again. Whether that agent also reads
 * the copy the one before kept is not known, so only what the person sees is judged: the message run once and shown
 * once, and one result for it. An agent that read the message before it ended asks nothing. Not yet run on a real
 * agent either.
 */

const RESULT = "one result for the held messages";
const EXIT_RESULT = "one result for the held message";

/** A measure judged by a count, not a time: what was counted is its note. */
function counted(name: string, fields: { readonly verdict: Verdict; readonly note: string }): Measure {
  return {
    name,
    ms: undefined,
    isEndSeen: true,
    boundMs: undefined,
    isInformation: false,
    verdict: fields.verdict,
    note: fields.note,
    waitingBehind: [],
  };
}

function seenCount(timeline: readonly Observation[], look: (seen: Observation) => boolean): number {
  return timeline.filter(look).length;
}

/** Exactly once passes; never or more than once fails, saying how many. */
function onceMeasure(name: string, count: number): Measure {
  if (count === 1) {
    return counted(name, { verdict: "passed", note: "once" });
  }
  if (count === 0) {
    return counted(name, { verdict: "failed", note: "never" });
  }
  return counted(name, { verdict: "failed", note: `${count} times` });
}

function heldMeasures(judging: Judging, message: SentMessage): readonly Measure[] {
  const { timeline, check } = judging;
  const commands = seenCount(
    timeline,
    (seen) => seen.source === "fromAgent" && isRuleRecord(seen.record, check.commandStarted, message.marker),
  );
  const echoes = seenCount(
    timeline,
    (seen) =>
      seen.source === "desktopOut" &&
      seen.record.type === "user" &&
      seen.record.isReplay === true &&
      seen.record.uuid === message.uuid,
  );
  return [
    onceMeasure(`${message.label}'s command started`, commands),
    onceMeasure(`${message.label} shown to Desktop as taken in`, echoes),
  ];
}

function namedResults(
  timeline: readonly Observation[],
  held: readonly SentMessage[],
): readonly Observation[] {
  return timeline.filter(
    (seen) =>
      seen.source === "desktopOut" &&
      seen.record.type === "result" &&
      held.some((message) => message.uuid === seen.record.user_message_uuid),
  );
}

function shownText(record: JsonRecord): string {
  return arrayField(recordField(record, "message"), "content")
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "")
    .join("");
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

/** The held messages' turn ends once, with a result naming the first of them, not an error, after an answer shown. */
function oneResult(judging: Judging, held: readonly [SentMessage, ...SentMessage[]]): Measure {
  let name = RESULT;
  let named = "naming the first, with its reply";
  if (held.length === 1) {
    name = EXIT_RESULT;
    named = "naming it, with its reply";
  }
  const results = namedResults(judging.timeline, held);
  const [ended] = results;
  const result = ended?.record;
  if (ended === undefined || result === undefined) {
    return counted(name, { verdict: "failed", note: "no result named a held message" });
  }
  if (results.length > 1) {
    return counted(name, { verdict: "failed", note: `${results.length} results named the held messages` });
  }
  if (result.user_message_uuid !== held[0].uuid) {
    return counted(name, {
      verdict: "failed",
      note: "the result named the second held message, not the first",
    });
  }
  if (result.is_error === true) {
    return counted(name, { verdict: "failed", note: "the result was an error" });
  }
  if (!isAnswerShown(judging.timeline, ended)) {
    return counted(name, { verdict: "failed", note: "Desktop was shown no answer before it" });
  }
  return counted(name, { verdict: "passed", note: named });
}

/** When the check, as Desktop, sent Stop after `after`. */
function stopSentAt(timeline: readonly Observation[], after: number): number | undefined {
  return firstSeen(timeline, {
    source: "desktopIn",
    after,
    where: (record: JsonRecord): boolean =>
      record.type === "control_request" &&
      stringField(recordField(record, "request"), "subtype") === "interrupt",
  })?.at;
}

/** Whether the agent read either held message before the Stop, when the Stop held nothing unread. */
function isReadBeforeStop(judging: Judging, held: readonly SentMessage[], stopAt: number): boolean {
  return held.some((message) =>
    judging.timeline.some(
      (seen) =>
        seen.source === "transcript" &&
        seen.at < stopAt &&
        isRuleRecord(seen.record, judging.check.read, message.marker),
    ),
  );
}

/** When the translator started the agent again after `after`, which it does only once the one before has ended. */
function restartAt(timeline: readonly Observation[], after: number): number | undefined {
  return firstSeen(timeline, {
    source: "toAgent",
    after,
    where: (record: JsonRecord): boolean => record.method === "initialize",
  })?.at;
}

/** The message held as the agent ended: run once and shown once, and one result for it. */
function exitHoldingMeasures(judging: Judging): readonly Measure[] {
  const { steered, stopped } = judging.run;
  const sent = sentOf(judging.timeline, steered);
  if (steered === undefined || sent === undefined) {
    return [unanswered(EXIT_RESULT, { boundMs: 0, note: stopped ?? "the held message was never sent" })];
  }
  const endedBy = restartAt(judging.timeline, sent);
  if (endedBy === undefined) {
    return [unanswered(EXIT_RESULT, { boundMs: 0, note: stopped ?? "the agent was never started again" })];
  }
  if (isReadBeforeStop(judging, [steered], endedBy)) {
    const note = "the agent read the held message before it ended, so nothing was held";
    return [unanswered(EXIT_RESULT, { boundMs: 0, note })];
  }
  return [...heldMeasures(judging, steered), oneResult(judging, [steered])];
}

/** The two messages held at a Stop: each run once and shown once, and one result for both. */
function heldAtStopMeasures(judging: Judging): readonly Measure[] {
  const { steered, later, stopped } = judging.run;
  const sent = sentOf(judging.timeline, steered);
  if (steered === undefined || later === undefined || sent === undefined) {
    const note = stopped ?? "the held messages were never sent";
    return [unanswered(RESULT, { boundMs: 0, note })];
  }
  const stopAt = stopSentAt(judging.timeline, sent);
  if (stopAt === undefined) {
    return [unanswered(RESULT, { boundMs: 0, note: stopped ?? "Stop was never sent" })];
  }
  if (isReadBeforeStop(judging, [steered, later], stopAt)) {
    const note = "the agent read a held message before the Stop, so nothing was held at it";
    return [unanswered(RESULT, { boundMs: 0, note })];
  }
  return [
    ...heldMeasures(judging, steered),
    ...heldMeasures(judging, later),
    oneResult(judging, [steered, later]),
  ];
}

export { exitHoldingMeasures, heldAtStopMeasures };
