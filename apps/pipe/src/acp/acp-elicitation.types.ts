import type { JsonRecord } from "./acp.types.ts";

/*
 * Shapes for bridging `agy`'s `ask_question` to Claude Desktop's `AskUserQuestion`
 * `can_use_tool` interactive cards.
 */

interface RawChoiceSpec {
  readonly constValue: string;
  readonly rawTitle: string;
}

interface RawQuestionSpec {
  readonly rawQuestion: string;
  readonly isMultiSelect: boolean;
  readonly choices: readonly RawChoiceSpec[];
}

interface NormalizedChoice {
  readonly constValue: string;
  readonly rawTitle: string;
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
  readonly answer: string;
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
