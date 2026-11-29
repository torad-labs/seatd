import type { JsonRecord, ToolCard } from "./acp.types.ts";
import type {
  ElicitationBatch,
  ElicitationPlan,
  NormalizedChoice,
  NormalizedQuestion,
  RawChoiceSpec,
  RawQuestionSpec,
} from "./acp-elicitation.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Pure normalization from `agy acp` `ask_question` / `elicitation/create` into Claude Desktop's `AskUserQuestion`
 * schema (`1..4` questions per batch, `2..4` options per question, unique question and option labels, and trailing
 * `(Recommended)` badge).
 */

const MAX_QUESTIONS_PER_BATCH = 4;
const MIN_OPTIONS_PER_QUESTION = 2;
const MAX_OPTIONS_PER_QUESTION = 4;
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

function normalizeQuestion(
  spec: RawQuestionSpec,
  options: { readonly globalNumber: number; readonly seenQuestions: Set<string> },
): NormalizedQuestion {
  let baseQuestion = spec.rawQuestion.trim();
  if (baseQuestion.length === 0) {
    baseQuestion = `Question ${options.globalNumber}?`;
  }
  const questionText = uniqueText(baseQuestion, options.seenQuestions);
  const header = `Question ${options.globalNumber}`;
  const seenLabels = new Set<string>();
  const allChoices: NormalizedChoice[] = spec.choices.map((choice) => ({
    constValue: choice.constValue,
    rawTitle: choice.rawTitle.trim(),
    label: uniqueText(formatChoiceLabel(choice.rawTitle), seenLabels),
  }));
  const shown = allChoices.slice(0, MAX_OPTIONS_PER_QUESTION);
  const overflow = allChoices.slice(MAX_OPTIONS_PER_QUESTION).map((choice) => choice.label);
  const cardOptions = shown.map((choice, idx) => {
    let description = "";
    if (idx === MAX_OPTIONS_PER_QUESTION - 1 && overflow.length > 0) {
      description = `Or enter in Other: ${overflow.join(" | ")}`;
    }
    return wireObject([
      ["label", choice.label],
      ["description", description],
    ]);
  });
  return {
    fieldKey: spec.fieldKey,
    otherKey: spec.otherKey,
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

function buildBatchesFromSpecs(specs: readonly RawQuestionSpec[]): readonly ElicitationBatch[] | undefined {
  if (specs.length === 0 || specs.some((spec) => spec.choices.length < MIN_OPTIONS_PER_QUESTION)) {
    return undefined;
  }
  const batches: ElicitationBatch[] = [];
  for (let offset = 0; offset < specs.length; offset += MAX_QUESTIONS_PER_BATCH) {
    const slice = specs.slice(offset, offset + MAX_QUESTIONS_PER_BATCH);
    const seenQuestions = new Set<string>();
    const questions = slice.map((spec, idx) =>
      normalizeQuestion(spec, { globalNumber: offset + idx + 1, seenQuestions }),
    );
    batches.push({
      batchIndex: batches.length,
      questions,
      cardInput: wireObject([["questions", questions.map((question) => question.cardQuestion)]]),
    });
  }
  return batches;
}

function specsFromRawInput(raw: JsonRecord): readonly RawQuestionSpec[] {
  const entries = arrayField(raw, "questions").filter(isJsonRecord);
  const specs: RawQuestionSpec[] = [];
  for (const [index, entry] of entries.entries()) {
    const rawOptions = arrayField(entry, "options").filter(
      (option): option is string => typeof option === "string",
    );
    const choices: RawChoiceSpec[] = rawOptions
      .map((title, optionIdx) => ({ constValue: String(optionIdx + 1), rawTitle: title }))
      .filter((choice) => choice.rawTitle.trim().length > 0);
    const key = `q${index + 1}`;
    specs.push({
      fieldKey: key,
      otherKey: `${key}_other`,
      rawQuestion: stringField(entry, "question") ?? "",
      isMultiSelect: entry.is_multi_select === true,
      choices,
    });
  }
  return specs;
}

function choicesFromSchemaProperty(prop: JsonRecord): {
  readonly isMultiSelect: boolean;
  readonly choices: readonly RawChoiceSpec[];
} {
  const isMultiSelect = stringField(prop, "type") === "array";
  let rawVariants = arrayField(prop, "oneOf");
  if (isMultiSelect) {
    const schemaItems = recordField(prop, "items");
    rawVariants = arrayField(schemaItems, "anyOf");
    if (rawVariants.length === 0) {
      rawVariants = arrayField(schemaItems, "oneOf");
    }
  }
  const choices: RawChoiceSpec[] = [];
  for (const variant of rawVariants.filter(isJsonRecord)) {
    const constValue = stringField(variant, "const");
    const rawTitle = stringField(variant, "title") ?? constValue;
    if (constValue !== undefined && rawTitle !== undefined && rawTitle.trim().length > 0) {
      choices.push({ constValue, rawTitle });
    }
  }
  return { isMultiSelect, choices };
}

function specsFromRequestedSchema(schema: JsonRecord | undefined): readonly RawQuestionSpec[] | undefined {
  const properties = recordField(schema, "properties");
  if (properties === undefined) {
    return undefined;
  }
  const specs: RawQuestionSpec[] = [];
  for (const [key, value] of Object.entries(properties)) {
    if (!key.endsWith("_other")) {
      if (!isJsonRecord(value)) {
        return undefined;
      }
      const parsed = choicesFromSchemaProperty(value);
      if (parsed.choices.length < MIN_OPTIONS_PER_QUESTION) {
        return undefined;
      }
      specs.push({
        fieldKey: key,
        otherKey: `${key}_other`,
        rawQuestion: stringField(value, "title") ?? key,
        isMultiSelect: parsed.isMultiSelect,
        choices: parsed.choices,
      });
    }
  }
  return specs;
}

/** Builds the initial `AskUserQuestion` `ToolCard` for `agy`'s `ask_question` `tool_call` update. */
function askQuestionToolCardOf(raw: JsonRecord): ToolCard | undefined {
  const batches = buildBatchesFromSpecs(specsFromRawInput(raw));
  const first = batches?.[0];
  if (first === undefined) {
    return undefined;
  }
  return {
    name: "AskUserQuestion",
    input: first.cardInput,
    title: "AskUserQuestion",
    trackedTask: undefined,
  };
}

/** Builds the sequential `AskUserQuestion` batches for an incoming `agy` `elicitation/create` request. */
function elicitationPlanOf(params: JsonRecord, fallbackId: () => string): ElicitationPlan | undefined {
  const mode = stringField(params, "mode");
  if (mode !== undefined && mode !== "form") {
    return undefined;
  }
  const specs = specsFromRequestedSchema(recordField(params, "requestedSchema"));
  if (specs === undefined) {
    return undefined;
  }
  const batches = buildBatchesFromSpecs(specs);
  if (batches === undefined || batches.length === 0) {
    return undefined;
  }
  const explicitToolCallId = stringField(params, "toolCallId");
  const isSyntheticToolCall = explicitToolCallId === undefined;
  const toolCallId = explicitToolCallId ?? fallbackId();
  return { toolCallId, isSyntheticToolCall, batches };
}

export { askQuestionToolCardOf, elicitationPlanOf };
