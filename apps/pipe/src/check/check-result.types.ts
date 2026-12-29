import type { ScenarioName } from "./check-data.types.ts";
import type { SentMessage, SentRequest } from "./check-timeline.types.ts";

/*
 * What one check run did and found. A scenario run names what the check sent, so its questions can be answered
 * from the timeline; a question result is one line of the report.
 */

/** A change of model, and of effort where one was asked for with it, as the check sent it. */
interface SentChange {
  /** The model picked, by Desktop's name for it. */
  readonly model: string;
  readonly effort: string | undefined;
  readonly modelRequest: SentRequest;
  readonly effortRequest: SentRequest | undefined;
}

/** What the check sent in one scenario, and how the scenario ended. */
interface ScenarioRun {
  readonly name: ScenarioName;
  readonly first: SentMessage | undefined;
  readonly steered: SentMessage | undefined;
  readonly later: SentMessage | undefined;
  readonly sendNow: SentRequest | undefined;
  /** The model picked while the agent had work running, and the requests that asked for it. */
  readonly change: SentChange | undefined;
  /**
   * Desktop's stop of the command in the background: the person's, where the scenario is about it; where the command
   * never ends, the check's own, sent once it was done watching, and nothing from there on is the scenario's.
   */
  readonly stopTask: SentRequest | undefined;
  /** When the agent did what the later message waits for (its first command, or the background one). */
  readonly anchorAt: number | undefined;
  /** When the check stopped watching the scenario. */
  readonly endAt: number;
  /** Why the check stopped the scenario before it finished, when it did. */
  readonly stopped: string | undefined;
  /** Why the scenario asks nothing of this agent, when it does not: nothing was sent then. */
  readonly notApplicable: string | undefined;
  /** What went wrong with the session itself in the scenario, or as it came to rest after it. */
  readonly trouble: Trouble | undefined;
}

/** What a scenario found wrong beside what its question asks: it never passes then. */
interface Trouble {
  readonly verdict: "failed" | "unanswered";
  readonly note: string;
}

/**
 * A question passed, failed, could not be answered because the agent did not do what it was asked, or does not apply to
 * the agent, as a change of model to one that offers no other.
 */
type Verdict = "passed" | "failed" | "unanswered" | "notApplicable";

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
  | "exit-holding"
  | "model-change-mid-turn"
  | "model-change-background"
  | "model-change-subagent"
  | "model-change-stop-task"
  | "model-change-endless-now"
  | "model-change-endless-keep"
  | "model-change-endless-wait"
  | "starts-session";

interface QuestionResult {
  readonly id: QuestionId;
  /** The question, in the person's words. */
  readonly asks: string;
  readonly verdict: Verdict;
  readonly measures: readonly Measure[];
}

export type { Measure, QuestionId, QuestionResult, ScenarioRun, SentChange, Trouble, Verdict };
