import type { JsonRecord, ToolCard } from "./acp.types.ts";
import type {
  ElicitationBatch,
  ElicitationPlan,
  NormalizedChoice,
  NormalizedQuestion,
  RawChoiceSpec,
  RawQuestionSpec,
} from "./acp-elicitation.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Pure normalization from `agy`'s `ask_question` into Claude Desktop's `AskUserQuestion`
 * schema (`1..4` questions per batch, `2..4` options per question, unique question and option labels, and trailing
 * `(Recommended)` badge). The card always takes an answer of the person's own (Other), so a question with fewer options
 * than it needs is shown with choices that say the person takes none.
 */

const MAX_QUESTIONS_PER_BATCH = 4;
const MIN_OPTIONS_PER_QUESTION = 2;
const MAX_OPTIONS_PER_QUESTION = 4;
/** What fills a question up to the options its card needs. Picked, each reads to `agy` as what the person says. */
const NO_CHOICES: readonly string[] = ["Skip this question", "I will answer in the chat"];
const OWN_WORDS = "To answer in your own words, use Other.";
const RECOMMENDED_PREFIX = /^\(Recommended\)\s*(?<rest>.+)$/iu;

function formatChoiceLabel(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  const match = RECOMMENDED_PREFIX.exec(trimmed);
  const rest = match?.groups?.rest?.trim();
  if (rest !== undefined && rest.length > 0) {
    return `${rest} (Recommended)`;
  }
  if (trimmed.length > 0) {
    return trimmed;
  }
  return "Option";
}

function uniqueText(base: string, seen: Set<string>): string {
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  let suffix = 2;
  while (seen.has(`${base} (${suffix})`)) {
    suffix += 1;
  }
  const candidate = `${base} (${suffix})`;
  seen.add(candidate);
  return candidate;
}

/** The question's choices, with as many that take none as the card needs beside them. */
function withEnoughChoices(choices: readonly RawChoiceSpec[]): readonly RawChoiceSpec[] {
  const missing = NO_CHOICES.slice(0, Math.max(0, MIN_OPTIONS_PER_QUESTION - choices.length));
  return [...choices, ...missing.map((title) => ({ rawTitle: title, description: OWN_WORDS }))];
}

function normalizeQuestion(
  spec: RawQuestionSpec,
  options: { readonly globalNumber: number; readonly seenQuestions: Set<string> },
): NormalizedQuestion {
  let baseQuestion = spec.rawQuestion.trim();
  if (baseQuestion.length === 0) {
    baseQuestion = `Question ${options.globalNumber}?`;
  }
  const questionText = uniqueText(baseQuestion, options.seenQuestions);
  const header = spec.header ?? `Question ${options.globalNumber}`;
  const seenLabels = new Set<string>();
  const allChoices: NormalizedChoice[] = withEnoughChoices(spec.choices).map((choice) => ({
    rawTitle: choice.rawTitle.trim(),
    description: choice.description ?? "",
    label: uniqueText(formatChoiceLabel(choice.rawTitle), seenLabels),
  }));
  const shown = allChoices.slice(0, MAX_OPTIONS_PER_QUESTION);
  const overflow = allChoices.slice(MAX_OPTIONS_PER_QUESTION).map((choice) => choice.label);
  const cardOptions = shown.map((choice, idx) => {
    let { description } = choice;
    if (idx === MAX_OPTIONS_PER_QUESTION - 1 && overflow.length > 0) {
      description = `${description} Or enter in Other: ${overflow.join(" | ")}`.trim();
    }
    return wireObject([
      ["label", choice.label],
      ["description", description],
    ]);
  });
  return {
    questionText,
    header,
    isMultiSelect: spec.isMultiSelect,
    allChoices,
    cardQuestion: wireObject([
      ["question", questionText],
      ["header", header],
      ["options", cardOptions],
      ["multiSelect", spec.isMultiSelect],
    ]),
  };
}

/** The cards `specs` are asked with, in order. */
function questionBatchesOf(specs: readonly RawQuestionSpec[]): readonly ElicitationBatch[] {
  const batches: ElicitationBatch[] = [];
  for (let offset = 0; offset < specs.length; offset += MAX_QUESTIONS_PER_BATCH) {
    const slice = specs.slice(offset, offset + MAX_QUESTIONS_PER_BATCH);
    const seenQuestions = new Set<string>();
    const questions = slice.map((spec, idx) =>
      normalizeQuestion(spec, { globalNumber: offset + idx + 1, seenQuestions }),
    );
    batches.push({
      questions,
      cardInput: wireObject([["questions", questions.map((question) => question.cardQuestion)]]),
    });
  }
  return batches;
}

function specsFromRawInput(raw: JsonRecord): readonly RawQuestionSpec[] {
  const specs: RawQuestionSpec[] = [];
  for (const entry of arrayField(raw, "questions").filter(isJsonRecord)) {
    const rawOptions = arrayField(entry, "options").filter(
      (option): option is string => typeof option === "string",
    );
    const choices: RawChoiceSpec[] = rawOptions
      .filter((title) => title.trim().length > 0)
      .map((title) => ({ rawTitle: title }));
    const rawQuestion = stringField(entry, "question") ?? "";
    if (rawQuestion.trim().length > 0 || choices.length > 0) {
      specs.push({ rawQuestion, isMultiSelect: entry.is_multi_select === true, choices });
    }
  }
  return specs;
}

/** The card a batch of questions is asked on. */
function questionCardOf(batch: ElicitationBatch): ToolCard {
  return {
    name: "AskUserQuestion",
    input: batch.cardInput,
    title: "AskUserQuestion",
    trackedTask: undefined,
  };
}

/** Builds the initial `AskUserQuestion` `ToolCard` for `agy`'s `ask_question` `tool_call` update. */
function askQuestionToolCardOf(raw: JsonRecord): ToolCard | undefined {
  const [first] = questionBatchesOf(specsFromRawInput(raw));
  if (first === undefined) {
    return undefined;
  }
  return questionCardOf(first);
}

/** The batches the questions of the call `toolCallId` are asked in; nothing when it holds no question. */
function elicitationPlanOf(toolCallId: string, raw: JsonRecord): ElicitationPlan | undefined {
  const [first, ...rest] = questionBatchesOf(specsFromRawInput(raw));
  if (first === undefined) {
    return undefined;
  }
  return { toolCallId, batches: [first, ...rest] };
}

export {
  askQuestionToolCardOf,
  elicitationPlanOf,
  MIN_OPTIONS_PER_QUESTION,
  questionBatchesOf,
  questionCardOf,
};
