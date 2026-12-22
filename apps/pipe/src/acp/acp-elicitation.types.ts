import type { JsonRecord, JsonValue } from "./acp.types.ts";

/*
 * Shapes for bridging `agy acp` `ask_question` / `elicitation/create` forms to Claude Desktop's `AskUserQuestion`
 * `can_use_tool` interactive cards.
 */

interface RawChoiceSpec {
  readonly constValue: string;
  readonly rawTitle: string;
}

interface RawQuestionSpec {
  readonly fieldKey: string;
  readonly otherKey: string;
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
  readonly fieldKey: string;
  readonly otherKey: string;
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
  readonly isSyntheticToolCall: boolean;
  readonly batches: readonly ElicitationBatch[];
}

interface AnsweredQuestionSummary {
  readonly question: string;
  readonly answer: string;
}

interface PendingElicitation {
  readonly kind: "elicitation";
  readonly agyRequestId: JsonValue;
  readonly plan: ElicitationPlan;
  readonly batchIndex: number;
  readonly batchToolUseId: string;
  /** The id its card was drawn with, which Desktop is asked by. */
  readonly toolUseId: string;
  readonly content: Record<string, JsonValue>;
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
