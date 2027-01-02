import type { JsonRecord } from "./acp.types.ts";
import type { HookEvent } from "./acp-hook.types.ts";
import { type HookDecision, hookContextOf, joinedContextOf, UNSAID_BLOCK } from "./acp-hook-output.policy.ts";
import { POST_TOOL_USE_FAILURE } from "./acp-hook-settings.policy.ts";
import { arrayField, numberField, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";

/*
 * One of AGY's hooks as the person's Claude Code hooks: which Claude event it is, what that event's hooks are given on
 * stdin, and what AGY is answered from what they decided. Nothing is kept between two of AGY's hooks: each is read,
 * run and answered on its own.
 *
 * AGY's `SessionStart` is Claude's, its source always `startup`. Its first `PreInvocation` of a turn (`invocationNum`
 * 0, which AGY's JSON may leave out), of the chat the person speaks to, is `UserPromptSubmit` with AGY's
 * `lastUserInput` as the prompt. `PreToolUse`
 * and `PostToolUse` name the call as Claude Code names it (`toolCardOf`), and a `PostToolUse` that carries an error is
 * `PostToolUseFailure`. AGY's other hooks, a later `PreInvocation` and a subagent's turn, are none of Claude's.
 *
 * A hook may refuse, have the person asked, or add context, never allow: a `PreToolUse` that does neither says
 * nothing, so the call stays with Desktop's review. seatd's own hook asks the hooks of a call and of a prompt before it
 * answers AGY (`toolAnswerOf`, `invocationAnswerOf`), so AGY is given one answer for each and how it would weigh two
 * does not matter. A `SessionStart` or `UserPromptSubmit` hook's context is told to the model; a prompt a hook refuses
 * ends the turn with the reason shown. `PostToolUse` hooks run for what they do.
 */

/** What Claude Code tells the model when a PreToolUse hook refused a call without saying why. */
const UNSAID_DENIAL = "A PreToolUse hook refused this call.";
/** AGY's answer that has the person asked about a call. */
const ASKED = "force_ask";
const STARTUP = "startup";

/** One of AGY's hooks as a Claude event: its name, what its matcher is tested against, and its hooks' stdin. */
interface ClaudeCall {
  readonly event: HookEvent;
  readonly subject: string | undefined;
  readonly cwd: string;
  readonly input: JsonRecord;
}

function commonOf(payload: JsonRecord, event: HookEvent, cwd: string): JsonRecord {
  return wireObject([
    [
      "session_id",
      stringField(payload, "rootConversationId") ?? stringField(payload, "conversationId") ?? "",
    ],
    ["transcript_path", stringField(payload, "transcriptPath") ?? ""],
    ["cwd", cwd],
    ["hook_event_name", event],
  ]);
}

function isOwnTurn(payload: JsonRecord): boolean {
  const root = stringField(payload, "rootConversationId");
  return root === undefined || root === stringField(payload, "conversationId");
}

function toolCallOf(payload: JsonRecord, cwd: string, event: HookEvent): ClaudeCall | undefined {
  const call = recordField(payload, "toolCall");
  const name = stringField(call, "name");
  if (name === undefined) {
    return undefined;
  }
  const card = toolCardOf({ name, title: name, kind: "other", rawInput: recordField(call, "args") ?? {} });
  const input: JsonRecord = {
    ...commonOf(payload, event, cwd),
    ...wireObject([
      ["tool_name", card.name],
      ["tool_input", card.input],
      ["tool_use_id", stringField(call, "id") ?? ""],
    ]),
  };
  const error = stringField(payload, "error");
  if (event === POST_TOOL_USE_FAILURE) {
    return { event, subject: card.name, cwd, input: { ...input, error: error ?? "" } };
  }
  if (event === "PostToolUse") {
    return { event, subject: card.name, cwd, input: { ...input, ...wireObject([["tool_response", {}]]) } };
  }
  return { event, subject: card.name, cwd, input };
}

/** The Claude event one of AGY's hooks is, or `undefined` for a hook no Claude hook answers. */
function claudeCallOf(payload: JsonRecord): ClaudeCall | undefined {
  const cwd =
    stringField(payload, "cwd") ??
    arrayField(payload, "workspacePaths").find((path) => typeof path === "string");
  if (typeof cwd !== "string" || cwd === "") {
    return undefined;
  }
  switch (stringField(payload, "hookEventName")) {
    case "SessionStart":
      return {
        event: "SessionStart",
        subject: STARTUP,
        cwd,
        input: {
          ...commonOf(payload, "SessionStart", cwd),
          source: STARTUP,
          model: stringField(payload, "modelName") ?? "",
        },
      };
    case "PreInvocation":
      if ((numberField(payload, "invocationNum") ?? 0) !== 0 || !isOwnTurn(payload)) {
        return undefined;
      }
      return {
        event: "UserPromptSubmit",
        subject: undefined,
        cwd,
        input: {
          ...commonOf(payload, "UserPromptSubmit", cwd),
          prompt: stringField(payload, "lastUserInput") ?? "",
        },
      };
    case "PreToolUse":
      return toolCallOf(payload, cwd, "PreToolUse");
    case "PostToolUse": {
      let event: HookEvent = "PostToolUse";
      if ((stringField(payload, "error") ?? "") !== "") {
        event = POST_TOOL_USE_FAILURE;
      }
      return toolCallOf(payload, cwd, event);
    }
    default:
      return undefined;
  }
}

function systemStepOf(text: string): JsonRecord {
  return { systemMessage: { systemMessage: hookContextOf([text]) } };
}

/**
 * What AGY is answered once the hooks of `event` decided: `undefined` when they said nothing AGY acts on, which for
 * `PreToolUse` is no answer at all, so AGY's own asking stands.
 */
function agyAnswerOf(event: HookEvent, decisions: readonly HookDecision[]): JsonRecord | undefined {
  const block = decisions.find((decision) => decision.isBlocking);
  const context = joinedContextOf(decisions);
  if (event === "PreToolUse") {
    if (block !== undefined) {
      return { decision: "deny", reason: block.reason ?? UNSAID_DENIAL };
    }
    if (decisions.some((decision) => decision.isAsking === true)) {
      return { decision: ASKED };
    }
    return undefined;
  }
  if (event === "UserPromptSubmit" && block !== undefined) {
    return {
      injectSteps: [{ errorMessage: { userMessage: block.reason ?? UNSAID_BLOCK } }],
      terminationBehavior: "terminate",
    };
  }
  if ((event === "UserPromptSubmit" || event === "SessionStart") && context !== undefined) {
    return { injectSteps: [systemStepOf(context)] };
  }
  return undefined;
}

/**
 * AGY's answer to a call once the Claude hooks and the session have each answered: a hook's refusal stands, as does
 * the session's; a hook that has the person asked turns the session's yes into AGY's asking.
 */
function toolAnswerOf(claude: JsonRecord | undefined, session: JsonRecord): JsonRecord {
  if (claude?.decision !== ASKED || session.decision === "deny") {
    return session;
  }
  return { ...session, decision: ASKED };
}

/** AGY's answer to a model call: the session's steps, then the Claude hooks', and their ending of the turn if any. */
function invocationAnswerOf(claude: JsonRecord | undefined, session: JsonRecord): JsonRecord {
  if (claude === undefined) {
    return session;
  }
  const steps = [...arrayField(session, "injectSteps"), ...arrayField(claude, "injectSteps")];
  return { ...session, ...claude, injectSteps: steps };
}

/** Whether a hook's plain stdout is context for the model, as Claude Code takes it for these two events alone. */
function takesPlainContext(event: HookEvent): boolean {
  return event === "UserPromptSubmit" || event === "SessionStart";
}

export type { ClaudeCall };
export { agyAnswerOf, claudeCallOf, invocationAnswerOf, takesPlainContext, toolAnswerOf };
