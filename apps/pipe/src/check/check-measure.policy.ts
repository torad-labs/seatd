import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { answerSeen, requestSent, sentAt } from "./check-events.policy.ts";
import type { Measure, ScenarioRun, Verdict } from "./check-result.types.ts";
import type { Observation, SentMessage, SentRequest } from "./check-timeline.types.ts";
import { waitingBehind } from "./check-waiting.policy.ts";

/*
 * How one time is judged. A measure from a start to an end passes within its bound; one whose end was never seen
 * fails once the check watched past the bound, with what was still open when the bound ran out; one the check
 * stopped watching before its bound is unanswered. A time shown for information is never judged.
 */

/** The verdict of questions that were asked. */
type JudgedVerdict = Exclude<Verdict, "notApplicable">;

/** What a question is answered from. */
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

/**
 * A verdict from others: any failure fails it, else any unanswered leaves it unanswered. What does not apply counts for
 * nothing beside what does.
 */
function verdictOf(verdicts: readonly Verdict[]): JudgedVerdict {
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
    isInformation: false,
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
    isInformation: false,
    verdict,
    note: undefined,
    waitingBehind: behind,
  };
}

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

/**
 * From Desktop's request to its answer. One refused fails however soon the refusal came, with the refusal's words: what
 * the check asks for is always clear and possible.
 */
function answerMeasure(
  judging: Judging,
  input: { readonly name: string; readonly request: SentRequest | undefined; readonly unsent: string },
): Measure {
  const { timeline } = judging;
  const { name, request } = input;
  const boundMs = judging.check.bounds.answerMs;
  const sent = requestSent(timeline, request)?.at;
  if (request === undefined || sent === undefined) {
    return unanswered(name, { boundMs, note: judging.run.stopped ?? input.unsent });
  }
  const answer = answerSeen(timeline, request.requestId);
  const measure = measured(judging, { name, start: sent, end: answer?.at, boundMs });
  const response = recordField(answer?.record, "response");
  if (response?.subtype !== "error") {
    return measure;
  }
  const note = `refused: ${JSON.stringify(stringField(response, "error") ?? "no reason given")}`;
  return { ...measure, verdict: "failed", note };
}

/** A time shown beside the judged ones and never judged: from `start` to `end`, or to the end of the watch. */
function information(
  judging: Judging,
  span: { readonly name: string; readonly start: number; readonly end: number | undefined },
): Measure {
  return {
    name: span.name,
    ms: (span.end ?? judging.run.endAt) - span.start,
    isEndSeen: span.end !== undefined,
    boundMs: undefined,
    isInformation: true,
    verdict: "passed",
    note: undefined,
    waitingBehind: [],
  };
}

/** The verdict of the measures a question is held to; a time shown for information never changes it. */
function judgedVerdictOf(measures: readonly Measure[]): JudgedVerdict {
  return verdictOf(measures.filter((measure) => !measure.isInformation).map((measure) => measure.verdict));
}

export type { Judging };
export {
  answerMeasure,
  counted,
  information,
  judgedVerdictOf,
  measured,
  onceMeasure,
  sentOf,
  unanswered,
  verdictOf,
};
