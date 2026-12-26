import type { JsonRecord, JsonValue } from "./acp.types.ts";
import type {
  AnsweredQuestionSummary,
  ElicitationBatch,
  NormalizedChoice,
  NormalizedQuestion,
} from "./acp-elicitation.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * Reads the person's answers from Claude Desktop's `AskUserQuestion` `updatedInput` (`answers`, `annotations`,
 * `response`), and words them as the questions' result.
 */

const NOTES_ONLY_SENTINEL = "(notes only)";
const SEPARATOR = ", ";

function findMatchingChoice(
  choices: readonly NormalizedChoice[],
  candidate: string,
): NormalizedChoice | undefined {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return (
    choices.find((choice) => choice.label === trimmed) ??
    choices.find((choice) => choice.rawTitle === trimmed) ??
    choices.find((choice) => choice.constValue === trimmed)
  );
}

function matchChoicePrefix(
  rest: string,
  ordered: readonly NormalizedChoice[],
): { readonly choice: NormalizedChoice; readonly consumed: number } | undefined {
  for (const choice of ordered) {
    for (const token of [choice.label, choice.rawTitle]) {
      const isMatch =
        token.length > 0 &&
        rest.startsWith(token) &&
        (rest.length === token.length || rest.startsWith(`${token}${SEPARATOR}`));
      if (isMatch) {
        return { choice, consumed: token.length };
      }
    }
  }
  return undefined;
}

function consumeUnmatchedSegment(rest: string): {
  readonly other: string | undefined;
  readonly consumed: number;
} {
  const nextComma = rest.indexOf(SEPARATOR);
  let segment = rest;
  let consumed = rest.length;
  if (nextComma >= 0) {
    segment = rest.slice(0, nextComma);
    consumed = nextComma + SEPARATOR.length;
  }
  const trimmed = segment.trim();
  if (trimmed.length > 0 && trimmed !== NOTES_ONLY_SENTINEL) {
    return { other: trimmed, consumed };
  }
  return { other: undefined, consumed };
}

function skipDelimiters(raw: string, start: number): number {
  let cursor = start;
  while (cursor < raw.length && (raw[cursor] === " " || raw[cursor] === ",")) {
    cursor += 1;
  }
  return cursor;
}

function splitMultiSelectString(
  raw: string,
  choices: readonly NormalizedChoice[],
): { readonly matched: readonly NormalizedChoice[]; readonly others: readonly string[] } {
  const matched: NormalizedChoice[] = [];
  const others: string[] = [];
  const ordered = [...choices].sort((left, right) => right.label.length - left.label.length);
  let cursor = skipDelimiters(raw, 0);
  while (cursor < raw.length) {
    const rest = raw.slice(cursor);
    const prefixHit = matchChoicePrefix(rest, ordered);
    if (prefixHit === undefined) {
      const unmatched = consumeUnmatchedSegment(rest);
      if (unmatched.other !== undefined) {
        others.push(unmatched.other);
      }
      cursor = skipDelimiters(raw, cursor + unmatched.consumed);
    } else {
      matched.push(prefixHit.choice);
      cursor = skipDelimiters(raw, cursor + prefixHit.consumed);
    }
  }
  return { matched, others };
}

interface GivenAnswer {
  readonly rawValue: JsonValue | undefined;
  readonly note: string | undefined;
}

function summaryOf(
  { questionText }: NormalizedQuestion,
  { said, note, separator }: Pick<AnsweredQuestionSummary, "said" | "note"> & { readonly separator: string },
): AnsweredQuestionSummary | undefined {
  const parts = [...said, note].filter((part) => part !== undefined && part.length > 0);
  if (parts.length === 0) {
    return undefined;
  }
  return { question: questionText, answer: [...new Set(parts)].join(separator), said, note };
}

function parseSingleAnswer(
  question: NormalizedQuestion,
  { rawValue, note }: GivenAnswer,
): AnsweredQuestionSummary | undefined {
  let text = "";
  if (typeof rawValue === "string") {
    text = rawValue.trim();
  } else if (Array.isArray(rawValue) && typeof rawValue[0] === "string") {
    text = rawValue[0].trim();
  }
  const choice = findMatchingChoice(question.allChoices, text);
  let said: readonly string[] = [];
  if (choice !== undefined) {
    said = [choice.label];
  } else if (text.length > 0 && text !== NOTES_ONLY_SENTINEL) {
    said = [text];
  }
  return summaryOf(question, { said, note, separator: "; " });
}

function collectArrayMultiAnswers(
  entries: readonly JsonValue[],
  choices: readonly NormalizedChoice[],
): { readonly matched: NormalizedChoice[]; readonly others: string[] } {
  const matched: NormalizedChoice[] = [];
  const others: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      const hit = findMatchingChoice(choices, entry);
      if (hit !== undefined) {
        matched.push(hit);
      } else if (entry.trim().length > 0 && entry.trim() !== NOTES_ONLY_SENTINEL) {
        others.push(entry.trim());
      }
    }
  }
  return { matched, others };
}

function parseMultiAnswer(
  question: NormalizedQuestion,
  { rawValue, note }: GivenAnswer,
): AnsweredQuestionSummary | undefined {
  const matched: NormalizedChoice[] = [];
  const others: string[] = [];
  if (Array.isArray(rawValue)) {
    const collected = collectArrayMultiAnswers(rawValue, question.allChoices);
    matched.push(...collected.matched);
    others.push(...collected.others);
  } else if (typeof rawValue === "string") {
    const split = splitMultiSelectString(rawValue, question.allChoices);
    matched.push(...split.matched);
    others.push(...split.others);
  }
  const said = [...matched.map((choice) => choice.label), ...others];
  return summaryOf(question, { said, note, separator: SEPARATOR });
}

/**
 * What the person entered on the question card `toolUseId`, in Desktop's `control_response`; nothing when they
 * declined, Desktop could not ask, or the answer names another question's card.
 */
function answeredInputOf(response: JsonRecord, toolUseId: string): JsonRecord | undefined {
  const body = recordField(response, "response");
  const answeredFor = stringField(body, "toolUseID");
  const isAllowed =
    stringField(response, "subtype") === "success" &&
    stringField(body, "behavior") === "allow" &&
    (answeredFor === undefined || answeredFor === toolUseId);
  if (!isAllowed) {
    return undefined;
  }
  return recordField(body, "updatedInput");
}

/** The person's answers to one batch of questions. */
function parseElicitationBatchAnswer(
  batch: ElicitationBatch,
  updatedInput: JsonRecord | undefined,
): { readonly summaries: readonly AnsweredQuestionSummary[]; readonly isComplete: boolean } {
  const answers = recordField(updatedInput, "answers");
  const annotations = recordField(updatedInput, "annotations");
  const summaries: AnsweredQuestionSummary[] = [];
  for (const question of batch.questions) {
    const note = stringField(recordField(annotations, question.questionText), "notes")?.trim();
    const given = { rawValue: answers?.[question.questionText], note };
    let summary: AnsweredQuestionSummary | undefined;
    if (question.isMultiSelect) {
      summary = parseMultiAnswer(question, given);
    } else {
      summary = parseSingleAnswer(question, given);
    }
    if (summary !== undefined) {
      summaries.push(summary);
    }
  }
  const response = stringField(updatedInput, "response")?.trim() ?? "";
  const [first] = batch.questions;
  if (summaries.length === 0 && response.length > 0 && first !== undefined && batch.questions.length === 1) {
    summaries.push({ question: first.questionText, answer: response, said: [response], note: undefined });
  }
  return { summaries, isComplete: summaries.length === batch.questions.length };
}

/** Formats the `AskUserQuestion` `tool_result` text written to Desktop and the Claude JSONL transcript. */
function formatAskUserQuestionResult(summaries: readonly AnsweredQuestionSummary[]): string {
  if (summaries.length === 0) {
    return "The user skipped the questions.";
  }
  const formatted = summaries.map((entry) => `"${entry.question}"="${entry.answer}"`).join(", ");
  return `Your questions have been answered: ${formatted}. You can now continue with these answers.`;
}

export { answeredInputOf, formatAskUserQuestionResult, parseElicitationBatchAnswer };
