import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { drawnCallOf } from "./acp-interaction-calls.policy.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * What an adapter asks of a session, as the line that asks the session for it. The adapter names no Desktop frame,
 * and the session is asked exactly as Desktop asks it, so each request keeps the one way it is served.
 */

interface RecordAction {
  readonly id: string;
  readonly name: string;
  readonly payload: JsonRecord;
}

/** The session's line for an action, and whether the session answers it by the action's id. */
interface AskedLine {
  readonly line: JsonRecord;
  readonly isAnswered: boolean;
}

function requestOf(id: string, request: readonly (readonly [string, JsonValue | undefined])[]): AskedLine {
  const line = wireObject([
    ["type", "control_request"],
    ["request_id", id],
    ["request", wireObject(request)],
  ]);
  return { line, isAnswered: true };
}

function messageOf(id: string, payload: JsonRecord): AskedLine | undefined {
  const content = stringField(payload, "text");
  if (content === undefined) {
    return undefined;
  }
  const line = wireObject([
    ["type", "user"],
    ["uuid", id],
    ["message", { role: "user", content }],
    ["parent_tool_use_id", null],
  ]);
  return { line, isAnswered: false };
}

/** An answer to a card names the card, its call by the id the card has it under, and exactly what the card showed. */
function cardAnswerOf(payload: JsonRecord, decided: JsonRecord): AskedLine | undefined {
  const prompt = stringField(payload, "prompt");
  const call = stringField(payload, "call");
  if (prompt === undefined || call === undefined) {
    return undefined;
  }
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", prompt],
    ["response", { ...wireObject([["toolUseID", drawnCallOf(call)]]), ...decided }],
  ]);
  return { line: { type: "control_response", response }, isAnswered: false };
}

function permissionOf(payload: JsonRecord): AskedLine | undefined {
  const input = recordField(payload, "input");
  if (payload.decision === "allow" && input !== undefined) {
    return cardAnswerOf(payload, { behavior: "allow", updatedInput: input });
  }
  if (payload.decision === "deny") {
    return cardAnswerOf(payload, { behavior: "deny", message: "Permission denied" });
  }
  return undefined;
}

function questionOf(payload: JsonRecord): AskedLine | undefined {
  const input = recordField(payload, "input");
  const answers = recordField(payload, "answers");
  if (input === undefined || answers === undefined) {
    return undefined;
  }
  return cardAnswerOf(payload, { behavior: "allow", updatedInput: { ...input, answers } });
}

function settingOf({ id, name, payload }: RecordAction): AskedLine | undefined {
  const value = stringField(payload, "value");
  if (value === undefined) {
    return undefined;
  }
  switch (name) {
    case "set_model":
      return requestOf(id, [
        ["subtype", "set_model"],
        ["model", value],
      ]);
    case "set_effort":
      return requestOf(id, [
        ["subtype", "apply_flag_settings"],
        ["settings", { effortLevel: value }],
      ]);
    case "set_mode":
      return requestOf(id, [
        ["subtype", "set_permission_mode"],
        ["mode", value],
      ]);
    default:
      return undefined;
  }
}

/** The line that asks the session for `action`; none for one no session serves or that lacks what it needs. */
function askedLineOf(action: RecordAction): AskedLine | undefined {
  const { id, name, payload } = action;
  switch (name) {
    case "input":
      return messageOf(id, payload);
    case "interrupt":
      return requestOf(id, [["subtype", "interrupt"]]);
    case "stop_task":
      return requestOf(id, [
        ["subtype", "stop_task"],
        ["task_id", stringField(payload, "task")],
      ]);
    case "permission":
      return permissionOf(payload);
    case "question":
      return questionOf(payload);
    default:
      return settingOf(action);
  }
}

/** The action a line holds, if it holds one. */
function recordActionOf(line: JsonRecord): RecordAction | undefined {
  const id = stringField(line, "action");
  const name = stringField(line, "name");
  if (id === undefined || id.length === 0 || name === undefined) {
    return undefined;
  }
  return { id, name, payload: recordField(line, "payload") ?? {} };
}

export { askedLineOf, recordActionOf };
