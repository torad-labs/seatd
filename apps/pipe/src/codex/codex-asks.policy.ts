import type { JsonRecord, JsonValue, ToolCard } from "../acp/acp.types.ts";
import { type CardCall, cardOutcomeOf } from "../acp/acp-card-decision.policy.ts";
import { questionBatchesOf } from "../acp/acp-elicitation.policy.ts";
import type { ElicitationBatch, RawQuestionSpec } from "../acp/acp-elicitation.types.ts";
import {
  answeredInputOf,
  formatAskUserQuestionResult,
  parseElicitationBatchAnswer,
} from "../acp/acp-elicitation-answers.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { AskAnswer, CodexAsk } from "./codex-asks.types.ts";

/*
 * What Codex asks the person, as Desktop is asked it, and Desktop's answer as Codex takes it. The shapes are codex-cli
 * 0.170.0's (`codex app-server generate-json-schema`): `ToolRequestUserInput*`, `McpServerElicitationRequest*`,
 * `PermissionsRequestApproval*` and the two approvals' `decision`.
 */

const DECLINED_QUESTIONS = "The user declined to answer these questions.";
/** The name Desktop shows as asking a question Codex itself asks in a form. */
const CODEX_ASKER = "codex";
/** Codex asks leave for a connector's tool call as an elicitation whose `_meta` says it is that, not a question. */
const APPROVAL_KIND = "codex_approval_kind";
const TOOL_CALL_APPROVAL = "mcp_tool_call";

/** An approval put as one card: only an allow of the exact call shown is accepted (`cardOutcomeOf`). */
function approvalAskOf(
  card: ToolCard,
  options: { readonly accepted: JsonRecord; readonly unanswered: JsonRecord; readonly isDrawnHere: boolean },
): CodexAsk {
  return {
    shown: { kind: "card", card, isDrawnHere: options.isDrawnHere },
    accepted: options.accepted,
    unanswered: options.unanswered,
    answerOf: (response: JsonRecord, call: CardCall): AskAnswer => {
      if (cardOutcomeOf(response, call).kind === "approved") {
        return { reply: options.accepted, text: "Allowed.", isError: false };
      }
      return { reply: options.unanswered, text: "Not allowed.", isError: true };
    },
  };
}

/** A step of Codex's own (a command, a change of files), which waits for leave to run. */
function stepApprovalOf(card: ToolCard): CodexAsk {
  return approvalAskOf(card, {
    accepted: { decision: "accept" },
    unanswered: { decision: "decline" },
    isDrawnHere: false,
  });
}

/** A place as Codex names one: a path, a pattern, or a folder it knows by a name of its own. */
function placeOf(entry: JsonRecord): string {
  const path = recordField(entry, "path");
  const special = recordField(path, "value");
  const named = stringField(path, "path") ?? stringField(path, "pattern") ?? stringField(special, "path");
  const place = named ?? stringField(special, "kind") ?? "";
  const subpath = stringField(special, "subpath");
  if (subpath === undefined) {
    return place;
  }
  return `${place}/${subpath}`;
}

/** The access asked for, one part each: the network, and each place with what may be done there. */
function accessPartsOf(permissions: JsonRecord): readonly string[] {
  const parts: string[] = [];
  if (recordField(permissions, "network")?.enabled === true) {
    parts.push("network");
  }
  const files = recordField(permissions, "fileSystem");
  const entries = arrayField(files, "entries").filter(isJsonRecord);
  parts.push(...entries.map((entry) => `${stringField(entry, "access") ?? "access"} ${placeOf(entry)}`));
  for (const access of ["read", "write"]) {
    parts.push(...arrayField(files, access).map((place) => `${access} ${String(place)}`));
  }
  return [...new Set(parts)];
}

/** Codex asks for more access than its sandbox gives: allowed, it is given exactly what it asked, for this turn. */
function accessAskOf(params: JsonRecord): CodexAsk {
  const permissions = recordField(params, "permissions") ?? {};
  const card: ToolCard = {
    name: "codex_permissions",
    input: wireObject([
      ["reason", stringField(params, "reason")],
      ["permissions", permissions],
    ]),
    title: `Give Codex access: ${accessPartsOf(permissions).join(", ")}`,
    trackedTask: undefined,
  };
  return approvalAskOf(card, {
    accepted: { permissions, scope: "turn" },
    unanswered: { permissions: {}, scope: "turn" },
    isDrawnHere: true,
  });
}

/** A connector asks the person something, or Codex asks leave for a connector's tool call in the same shape. */
function elicitationAskOf(params: JsonRecord): CodexAsk {
  const isApproval = recordField(params, "_meta")?.[APPROVAL_KIND] === TOOL_CALL_APPROVAL;
  let accepted: JsonRecord | undefined;
  let unanswered: JsonRecord = { action: "cancel" };
  if (isApproval) {
    accepted = { action: "accept" };
    unanswered = { action: "decline" };
  }
  return {
    shown: {
      kind: "elicitation",
      elicitation: {
        serverName: stringField(params, "serverName") ?? "",
        message: stringField(params, "message") ?? "",
        mode: stringField(params, "mode") ?? "form",
        url: stringField(params, "url"),
        elicitationId: stringField(params, "elicitationId"),
        requestedSchema: params.requestedSchema,
      },
    },
    accepted,
    unanswered,
    answerOf: (response: JsonRecord): AskAnswer => {
      const body = recordField(response, "response");
      const action = stringField(body, "action");
      if (action === "accept") {
        return {
          reply: wireObject([
            ["action", action],
            ["content", body?.content],
          ]),
          text: action,
          isError: false,
        };
      }
      if (action === "decline") {
        return { reply: { action }, text: action, isError: true };
      }
      return { reply: unanswered, text: "cancel", isError: true };
    },
  };
}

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
  answerOf: (question: AskedQuestion, at: number) => string | undefined,
): JsonRecord {
  const answers = questions.map((question, at): [string, JsonValue] => {
    const answer = answerOf(question, at);
    if (answer === undefined || answer.length === 0) {
      return [question.id, { answers: [] }];
    }
    return [question.id, { answers: [answer] }];
  });
  return { answers: Object.fromEntries(answers) };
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
      const said = new Map(summaries.map(({ question, answer }) => [question, answer]));
      return {
        reply: answersReplyOf(questions, (_question, at) =>
          said.get(batch.questions[at]?.questionText ?? ""),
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
        reply: answersReplyOf(questions, ({ id }) => stringField(content, id)),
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
  const [batch, ...more] = questionBatchesOf(specs) ?? [];
  if (batch === undefined || more.length > 0 || questions.some(({ isSecret }) => isSecret)) {
    return formAskOf(questions);
  }
  return choiceAskOf(questions, batch);
}

export { accessAskOf, elicitationAskOf, questionAskOf, stepApprovalOf };
