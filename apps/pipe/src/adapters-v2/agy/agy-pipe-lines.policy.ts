import { isJsonRecord, numberField, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyCall, AgyHookEvent, AgyHookRun, AgyLine, AgySettings } from "./agy-pipe.types.ts";

/*
 * `agy`'s own pipe, one JSON object a line both ways (agy 1.6.2): the arguments that open it, what is written to it
 * and what each line it writes says. A conversation goes on in a later process through `--conversation`.
 */

const PIPE_ARGS = ["--print=", "--input-format", "stream-json", "--output-format", "stream-json"] as const;
const HOOK_EVENTS: ReadonlySet<string> = new Set(["PreToolUse", "PreInvocation", "PostInvocation", "Stop"]);

function isHookEvent(name: string | undefined): name is AgyHookEvent {
  return name !== undefined && HOOK_EVENTS.has(name);
}

function pipeArgsOf(settings: AgySettings, conversation: string | undefined): readonly string[] {
  const args: string[] = [...PIPE_ARGS];
  for (const [flag, value] of [
    ["--conversation", conversation],
    ["--model", settings.model],
    ["--effort", settings.effort],
    ["--mode", settings.mode],
  ] as const) {
    if (value !== undefined) {
      args.push(flag, value);
    }
  }
  return args;
}

function messageLineOf(text: string): string {
  const message = { role: "user", content: [{ type: "text", text }] };
  return `${JSON.stringify({ event: "user", message })}\n`;
}

function resultOf(result: JsonRecord | undefined): AgyLine {
  let error: string | undefined;
  if (stringField(result, "status") === "ERROR") {
    error = stringField(result, "error") ?? "agy ended the turn with an error";
  }
  return {
    kind: "result",
    error,
    isInterrupted: stringField(result, "finished_reason") === "interrupted",
  };
}

function stepLinesOf(update: JsonRecord | undefined): readonly AgyLine[] {
  const step = numberField(update, "step_index");
  if (step === undefined) {
    return [];
  }
  const lines: AgyLine[] = [];
  const text = stringField(update, "text_delta");
  if (text !== undefined && stringField(update, "step_type") === "agent_response") {
    lines.push({ kind: "text", step, text });
  }
  if (stringField(update, "state") !== "ACTIVE") {
    lines.push({ kind: "ended", step });
  }
  return lines;
}

function agyLinesOf(line: string): readonly AgyLine[] {
  const record: unknown = JSON.parse(line);
  if (!isJsonRecord(record)) {
    throw new Error("agy wrote a line that is no record");
  }
  const event = stringField(record, "event");
  if (event === "step_update") {
    return stepLinesOf(recordField(record, "step_update"));
  }
  if (event === "result") {
    return [resultOf(recordField(record, "result"))];
  }
  const conversation = stringField(record, "conversation_id");
  if (event === "init" && conversation !== undefined) {
    return [{ kind: "ready", conversation }];
  }
  return [];
}

function callOf(payload: JsonRecord): AgyCall | undefined {
  const call = recordField(payload, "toolCall");
  const id = stringField(call, "id");
  const name = stringField(call, "name");
  if (id === undefined || name === undefined) {
    return undefined;
  }
  return { id, name, input: recordField(call, "args") ?? {} };
}

/** What a hook was run for; nothing for an event the session has no part in. */
function hookRunOf(payload: JsonRecord, answer: AgyHookRun["answer"]): AgyHookRun | undefined {
  const event = stringField(payload, "hookEventName");
  const conversation = stringField(payload, "conversationId");
  if (!isHookEvent(event) || conversation === undefined) {
    return undefined;
  }
  return {
    event,
    conversation,
    root: stringField(payload, "rootConversationId") ?? conversation,
    call: callOf(payload),
    step: numberField(payload, "stepIdx"),
    isIdle: payload.fullyIdle === true,
    answer,
  };
}

export { agyLinesOf, hookRunOf, messageLineOf, pipeArgsOf };
