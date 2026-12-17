import type { AgentCheck } from "./check-data.types.ts";
import { sentAt } from "./check-events.policy.ts";
import type { Measure, ScenarioRun, Verdict } from "./check-result.types.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";
import { waitingBehind } from "./check-waiting.policy.ts";

/*
 * How one time is judged. A measure from a start to an end passes within its bound; one whose end was never seen
 * fails once the check watched past the bound, with what was still open when the bound ran out; one the check
 * stopped watching before its bound is unanswered. A time shown for information is never judged.
 */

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

/** A question's verdict from its judged measures: any failure fails it, else any unanswered leaves it unanswered. */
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
function judgedVerdictOf(measures: readonly Measure[]): Verdict {
  return verdictOf(measures.filter((measure) => !measure.isInformation).map((measure) => measure.verdict));
}

export type { Judging };
export { information, judgedVerdictOf, measured, sentOf, unanswered, verdictOf };
