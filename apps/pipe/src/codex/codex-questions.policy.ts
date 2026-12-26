import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import type { CardCall } from "../acp/acp-card-decision.policy.ts";
import { MIN_OPTIONS_PER_QUESTION, questionBatchesOf } from "../acp/acp-elicitation.policy.ts";
import type {
  AnsweredQuestionSummary,
  ElicitationBatch,
  RawQuestionSpec,
} from "../acp/acp-elicitation.types.ts";
import {
  answeredInputOf,
  formatAskUserQuestionResult,
  parseElicitationBatchAnswer,
} from "../acp/acp-elicitation-answers.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { AskAnswer, CodexAsk } from "./codex-asks.types.ts";

/*
 * Questions with choices or to be answered in words, as Desktop is asked them, and the person's answers as Codex takes
 * them: codex-cli 0.170.0's `ToolRequestUserInput*` (`codex app-server generate-json-schema`).
 */

const DECLINED_QUESTIONS = "The user declined to answer these questions.";
/** The name Desktop shows as asking a question Codex itself asks in a form. */
const CODEX_ASKER = "codex";

interface AskedQuestion {
  readonly id: string;
  readonly header: string;
  readonly text: string;
  readonly choices: readonly { readonly label: string; readonly description: string }[];
  readonly canSayOther: boolean;
  readonly isSecret: boolean;
}

function questionsOf(params: JsonRecord): readonly AskedQuestion[] {
  return arrayField(params, "questions")
    .filter(isJsonRecord)
    .map((question) => ({
      id: stringField(question, "id") ?? "",
      header: stringField(question, "header") ?? "",
      text: stringField(question, "question") ?? "",
      choices: arrayField(question, "options")
        .filter(isJsonRecord)
        .map((option) => ({
          label: stringField(option, "label") ?? "",
          description: stringField(option, "description") ?? "",
        })),
      canSayOther: question.isOther === true,
      isSecret: question.isSecret === true,
    }));
}

/** What Codex reads as the answers: each question's by its id, and none for one the person left out. */
function answersReplyOf(
  questions: readonly AskedQuestion[],
  answersOf: (question: AskedQuestion, at: number) => readonly string[],
): JsonRecord {
  const answers = questions.map((question, at): [string, JsonValue] => [
    question.id,
    { answers: [...answersOf(question, at)] },
  ]);
  return { answers: Object.fromEntries(answers) };
}

/** An answer as Codex's own client sends one: what was chosen, then the note beside it, marked as one. */
function answerPartsOf(summary: AnsweredQuestionSummary | undefined): readonly string[] {
  if (summary === undefined) {
    return [];
  }
  const { said, note } = summary;
  if (note === undefined || note.length === 0) {
    return said;
  }
  return [...said, `user_note: ${note}`];
}

const NO_ANSWERS: JsonRecord = { answers: {} };

/** Questions with choices, as the card Claude Code itself asks with. */
function choiceAskOf(questions: readonly AskedQuestion[], batch: ElicitationBatch): CodexAsk {
  return {
    shown: {
      kind: "card",
      card: {
        name: "AskUserQuestion",
        input: batch.cardInput,
        title: "AskUserQuestion",
        trackedTask: undefined,
      },
      isDrawnHere: true,
    },
    accepted: undefined,
    unanswered: NO_ANSWERS,
    answerOf: (response: JsonRecord, call: CardCall): AskAnswer => {
      const input = answeredInputOf(response, call.toolUseId);
      const { summaries } = parseElicitationBatchAnswer(batch, input);
      if (summaries.length === 0) {
        return { reply: NO_ANSWERS, text: DECLINED_QUESTIONS, isError: false };
      }
      const given = new Map(summaries.map((summary) => [summary.question, summary]));
      return {
        reply: answersReplyOf(questions, (_question, at) =>
          answerPartsOf(given.get(batch.questions[at]?.questionText ?? "")),
        ),
        text: formatAskUserQuestionResult(summaries),
        isError: false,
      };
    },
  };
}

/** One field of the form: the choices when only they will do, and else free text that names them. */
function fieldOf({ header, text, choices, canSayOther }: AskedQuestion): JsonRecord {
  const labels = choices.map(({ label }) => label);
  const field: JsonRecord = { type: "string", title: text };
  if (labels.length === 0) {
    return { ...field, description: header };
  }
  if (canSayOther) {
    return { ...field, description: `${header}: ${labels.join(" | ")}` };
  }
  return { ...field, description: header, enum: labels };
}

/**
 * Questions the card of choices cannot hold (one to be answered in words, one whose answer is a secret and must not
 * be drawn in the conversation, or more than fit), as a form.
 */
function formAskOf(questions: readonly AskedQuestion[]): CodexAsk {
  const secretFields = questions.filter(({ isSecret }) => isSecret).map(({ id }) => id);
  const requestedSchema: JsonRecord = {
    type: "object",
    properties: Object.fromEntries(questions.map((question) => [question.id, fieldOf(question)])),
  };
  return {
    shown: {
      kind: "elicitation",
      elicitation: {
        serverName: CODEX_ASKER,
        message: questions.map(({ text }) => text).join("\n"),
        mode: "form",
        url: undefined,
        elicitationId: undefined,
        requestedSchema,
        ...(secretFields.length > 0 && { secretFields }),
      },
    },
    accepted: undefined,
    unanswered: NO_ANSWERS,
    answerOf: (response: JsonRecord): AskAnswer => {
      const body = recordField(response, "response");
      if (stringField(body, "action") !== "accept") {
        return { reply: NO_ANSWERS, text: DECLINED_QUESTIONS, isError: false };
      }
      const content = recordField(body, "content");
      return {
        reply: answersReplyOf(questions, ({ id }) => {
          const typed = stringField(content, id) ?? "";
          if (typed.length === 0) {
            return [];
          }
          return [typed];
        }),
        text: "answered",
        isError: false,
      };
    },
  };
}

/** Codex asks the person questions of its own (its `request_user_input` tool). */
function questionAskOf(params: JsonRecord): CodexAsk {
  const questions = questionsOf(params);
  const specs = questions.map(
    ({ header, text, choices }): RawQuestionSpec => ({
      rawQuestion: text,
      header,
      isMultiSelect: false,
      choices: choices.map(({ label, description }) => ({ constValue: label, rawTitle: label, description })),
    }),
  );
  const [batch, ...more] = questionBatchesOf(specs);
  const isTyped = questions.some(
    ({ choices, isSecret }) => isSecret || choices.length < MIN_OPTIONS_PER_QUESTION,
  );
  if (batch === undefined || more.length > 0 || isTyped) {
    return formAskOf(questions);
  }
  return choiceAskOf(questions, batch);
}

export { questionAskOf };
