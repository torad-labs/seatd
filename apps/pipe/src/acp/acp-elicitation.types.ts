import type { JsonRecord } from "./acp.types.ts";

/*
 * Shapes for bridging `agy`'s `ask_question` to Claude Desktop's `AskUserQuestion`
 * `can_use_tool` interactive cards. The Codex translator asks with the same cards.
 */

interface RawChoiceSpec {
  readonly constValue: string;
  readonly rawTitle: string;
  /** What the program says of the choice, shown under it. */
  readonly description?: string;
}

interface RawQuestionSpec {
  readonly rawQuestion: string;
  /** The short name the program gives the question; with none it is numbered. */
  readonly header?: string;
  readonly isMultiSelect: boolean;
  readonly choices: readonly RawChoiceSpec[];
}

interface NormalizedChoice {
  readonly constValue: string;
  readonly rawTitle: string;
  readonly description: string;
  readonly label: string;
}

interface NormalizedQuestion {
  readonly questionText: string;
  readonly header: string;
  readonly isMultiSelect: boolean;
  readonly allChoices: readonly NormalizedChoice[];
  readonly cardQuestion: JsonRecord;
}

interface ElicitationBatch {
  readonly batchIndex: number;
  readonly questions: readonly NormalizedQuestion[];
  readonly cardInput: JsonRecord;
}

interface ElicitationPlan {
  readonly toolCallId: string;
  readonly batches: readonly ElicitationBatch[];
}

interface AnsweredQuestionSummary {
  readonly question: string;
  /** All the person gave, in words. */
  readonly answer: string;
  /** The choices they made and what they wrote in place of one. */
  readonly said: readonly string[];
  /** What they wrote beside it. */
  readonly note: string | undefined;
}

interface PendingElicitation {
  readonly kind: "elicitation";
  readonly plan: ElicitationPlan;
  readonly batchIndex: number;
  readonly batchToolUseId: string;
  /** The id its card was drawn with, which Desktop is asked by. */
  readonly toolUseId: string;
  readonly summaries: readonly AnsweredQuestionSummary[];
}

export type {
  AnsweredQuestionSummary,
  ElicitationBatch,
  ElicitationPlan,
  NormalizedChoice,
  NormalizedQuestion,
  PendingElicitation,
  RawChoiceSpec,
  RawQuestionSpec,
};
