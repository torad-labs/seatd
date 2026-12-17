import type { ScenarioName } from "./check-data.types.ts";
import type { SentMessage, SentRequest } from "./check-timeline.types.ts";

/*
 * What one check run did and found. A scenario run names what the check sent, so its questions can be answered
 * from the timeline; a question result is one line of the report.
 */

/** What the check sent in one scenario, and how the scenario ended. */
interface ScenarioRun {
  readonly name: ScenarioName;
  readonly first: SentMessage | undefined;
  readonly steered: SentMessage | undefined;
  readonly later: SentMessage | undefined;
  readonly sendNow: SentRequest | undefined;
  /** When the agent did what the later message waits for (its first command, or the background one). */
  readonly anchorAt: number | undefined;
  /** When the check stopped watching the scenario. */
  readonly endAt: number;
  /** Why the check stopped the scenario before it finished, when it did. */
  readonly stopped: string | undefined;
}

/** A question passed, failed, or could not be answered because the agent did not do what it was asked. */
type Verdict = "passed" | "failed" | "unanswered";

interface Measure {
  readonly name: string;
  /** The time measured; when the end was never seen, how long the check watched for it. */
  readonly ms: number | undefined;
  readonly isEndSeen: boolean;
  /** The bound it is judged against; none for a time shown for information. */
  readonly boundMs: number | undefined;
  /** Shown beside the judged times and never judged: it changes no verdict. */
  readonly isInformation: boolean;
  readonly verdict: Verdict;
  /** Why the measure could not be taken, when it could not. */
  readonly note: string | undefined;
  /** What was still open when the bound ran out, for a measure that failed. */
  readonly waitingBehind: readonly string[];
}

type QuestionId =
  | "turn-ends-at-reply"
  | "parallel-commands"
  | "mid-turn-foreground"
  | "mid-turn-background"
  | "mid-turn-waiting"
  | "mid-turn-thinking"
  | "send-now"
  | "held-at-stop"
  | "exit-holding";

interface QuestionResult {
  readonly id: QuestionId;
  /** The question, in the person's words. */
  readonly asks: string;
  readonly verdict: Verdict;
  readonly measures: readonly Measure[];
}

export type { Measure, QuestionId, QuestionResult, ScenarioRun, Verdict };
