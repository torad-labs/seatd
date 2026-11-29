import type { JsonRecord, JsonValue } from "./acp.types.ts";
import type {
  AnsweredQuestionSummary,
  ElicitationBatch,
  NormalizedChoice,
  NormalizedQuestion,
} from "./acp-elicitation.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * Pure answer parser converting Claude Desktop's `AskUserQuestion` `updatedInput` (`answers`, `annotations`, `response`)
 * into `agy acp` `elicitation/create` `content` (`q1`, `q1_other`, ...) and formatted `tool_result` text.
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

function parseSingleAnswer(
  question: NormalizedQuestion,
  input: { readonly rawValue: JsonValue | undefined; readonly note: string | undefined },
): { readonly content: Record<string, JsonValue>; readonly summary: AnsweredQuestionSummary | undefined } {
  let text = "";
  if (typeof input.rawValue === "string") {
    text = input.rawValue.trim();
  } else if (Array.isArray(input.rawValue) && typeof input.rawValue[0] === "string") {
    text = input.rawValue[0].trim();
  }
  const content: Record<string, JsonValue> = {};
  const choice = findMatchingChoice(question.allChoices, text);
  if (choice !== undefined) {
    content[question.fieldKey] = choice.constValue;
    if (input.note !== undefined && input.note.length > 0) {
      content[question.otherKey] = input.note;
    }
    return { content, summary: { question: question.questionText, answer: choice.label } };
  }
  let otherText = "";
  if (text.length > 0 && text !== NOTES_ONLY_SENTINEL) {
    otherText = text;
  }
  if (input.note !== undefined && input.note.length > 0 && input.note !== otherText) {
    if (otherText.length > 0) {
      otherText = `${otherText}; ${input.note}`;
    } else {
      otherText = input.note;
    }
  }
  if (otherText.length > 0) {
    content[question.otherKey] = otherText;
    return { content, summary: { question: question.questionText, answer: otherText } };
  }
  return { content, summary: undefined };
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
  input: { readonly rawValue: JsonValue | undefined; readonly note: string | undefined },
): { readonly content: Record<string, JsonValue>; readonly summary: AnsweredQuestionSummary | undefined } {
  const matched: NormalizedChoice[] = [];
  const others: string[] = [];
  if (Array.isArray(input.rawValue)) {
    const collected = collectArrayMultiAnswers(input.rawValue, question.allChoices);
    matched.push(...collected.matched);
    others.push(...collected.others);
  } else if (typeof input.rawValue === "string") {
    const split = splitMultiSelectString(input.rawValue, question.allChoices);
    matched.push(...split.matched);
    others.push(...split.others);
  }
  if (input.note !== undefined && input.note.length > 0 && !others.includes(input.note)) {
    others.push(input.note);
  }
  const consts = [...new Set(matched.map((choice) => choice.constValue))];
  const labels = [...new Set(matched.map((choice) => choice.label))];
  const content: Record<string, JsonValue> = {};
  if (consts.length > 0) {
    content[question.fieldKey] = consts;
  }
  if (others.length > 0) {
    content[question.otherKey] = others.join("; ");
  }
  const combined = [...labels, ...others];
  if (combined.length === 0) {
    return { content, summary: undefined };
  }
  return { content, summary: { question: question.questionText, answer: combined.join(", ") } };
}

/** Parses one `AskUserQuestion` `updatedInput` response into `agy` form fields and human-readable summaries. */
function parseElicitationBatchAnswer(
  batch: ElicitationBatch,
  updatedInput: JsonRecord | undefined,
): {
  readonly content: Record<string, JsonValue>;
  readonly summaries: readonly AnsweredQuestionSummary[];
  readonly isComplete: boolean;
} {
  const answers = recordField(updatedInput, "answers");
  const annotations = recordField(updatedInput, "annotations");
  const content: Record<string, JsonValue> = {};
  const summaries: AnsweredQuestionSummary[] = [];
  for (const question of batch.questions) {
    const note = stringField(recordField(annotations, question.questionText), "notes")?.trim();
    const rawValue = answers?.[question.questionText];
    let parsed: {
      readonly content: Record<string, JsonValue>;
      readonly summary: AnsweredQuestionSummary | undefined;
    };
    if (question.isMultiSelect) {
      parsed = parseMultiAnswer(question, { rawValue, note });
    } else {
      parsed = parseSingleAnswer(question, { rawValue, note });
    }
    Object.assign(content, parsed.content);
    if (parsed.summary !== undefined) {
      summaries.push(parsed.summary);
    }
  }
  const response = stringField(updatedInput, "response")?.trim();
  const [first] = batch.questions;
  if (
    Object.keys(content).length === 0 &&
    response !== undefined &&
    response.length > 0 &&
    first !== undefined &&
    batch.questions.length === 1
  ) {
    content[first.otherKey] = response;
    summaries.push({ question: first.questionText, answer: response });
  }
  const isComplete = batch.questions.length > 0 && summaries.length === batch.questions.length;
  return { content, summaries, isComplete };
}

/** Formats the `AskUserQuestion` `tool_result` text written to Desktop and the Claude JSONL transcript. */
function formatAskUserQuestionResult(summaries: readonly AnsweredQuestionSummary[]): string {
  if (summaries.length === 0) {
    return "The user skipped the questions.";
  }
  const formatted = summaries.map((entry) => `"${entry.question}"="${entry.answer}"`).join(", ");
  return `Your questions have been answered: ${formatted}. You can now continue with these answers.`;
}

export { formatAskUserQuestionResult, parseElicitationBatchAnswer };
