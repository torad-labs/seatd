import { isJsonRecord, numberField, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgySettings } from "../../acp/agy-connection.types.ts";
import type { AgyCall, AgyHookEvent, AgyHookRun, AgyLine, AgyMessage } from "./agy-pipe.types.ts";

/*
 * `agy`'s own pipe, one JSON object a line both ways (agy 1.6.2): the arguments that open it, what is written to it
 * and what each line it writes says. A conversation goes on in a later process through `--conversation`.
 */

const PIPE_ARGS = ["--print=", "--input-format", "stream-json", "--output-format", "stream-json"] as const;
/** How `agy` starts an answer it is to plan. */
const PLAN = "/plan ";
/** Before the record of the error it ends with, which it writes to its error output (agy 1.6.3). */
const GAVE_UP = "AGY_ERROR: ";
const EFFORT_REFUSED = /has no "[^"]*" effort/u;
const UNKNOWN_CONVERSATION = /conversation "[^"]*" not found/u;
/** The lines something waits on, and which nothing else tells: in a reply's own words these quotes are escaped. */
const AWAITED_EVENT = /"event":"(?:init|result)"/u;
const BROKEN_SHOWN_CHARS = 200;
/** Where each line begins of those run together, and what one that says a step is over still shows of it. */
const LINE_START = /(?=\{"event":)/u;
const STEP_UPDATE = '"event":"step_update"';
const STEP_GOES_ON = '"state":"ACTIVE"';
const STEP_NAMED = /"step_index":(?<step>\d+)[,}]/u;
const HOOK_EVENTS: ReadonlySet<string> = new Set(["PreToolUse", "PreInvocation", "Stop"]);

function isHookEvent(name: string | undefined): name is AgyHookEvent {
  return name !== undefined && HOOK_EVENTS.has(name);
}

function pipeArgsOf(settings: AgySettings, conversation: string | undefined): readonly string[] {
  const args: string[] = [...PIPE_ARGS];
  for (const [flag, value] of [
    ["--conversation", conversation],
    ["--model", settings.model],
    ["--effort", settings.effort],
  ] as const) {
    if (value !== undefined) {
      args.push(flag, value);
    }
  }
  return args;
}

function messageTextOf(given: AgyMessage): string {
  let { text } = given;
  if (given.isPlan === true) {
    text = `${PLAN}${text}`;
  }
  return text;
}

function messageLineOf(given: AgyMessage): string {
  const text = messageTextOf(given);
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

/** What the update adds to a reply. The pipe closes each reply with a line break that is not part of it. */
function replyTextOf(update: JsonRecord | undefined): string {
  if (stringField(update, "step_type") !== "agent_response") {
    return "";
  }
  const text = stringField(update, "text_delta") ?? "";
  if (stringField(update, "state") === "DONE" && text.endsWith("\n")) {
    return text.slice(0, -1);
  }
  return text;
}

function stepLinesOf(update: JsonRecord | undefined): readonly AgyLine[] {
  const step = numberField(update, "step_index");
  if (step === undefined) {
    return [];
  }
  const lines: AgyLine[] = [];
  const text = replyTextOf(update);
  if (text !== "") {
    lines.push({ kind: "text", step, text });
  }
  if (stringField(update, "state") !== "ACTIVE") {
    lines.push({ kind: "ended", step });
  }
  return lines;
}

/** Whether a line of `agy`'s output is one of its pipe's, and not words for a person. */
function isPipeLine(line: string): boolean {
  return line.startsWith("{");
}

/** Whether a line of `agy`'s error output is the record of the error it ends with. */
function isGiveUpLine(line: string): boolean {
  return line.startsWith(GAVE_UP);
}

/** The steps a broken line still says are over: each it tells of without saying that the step goes on. */
function endedStepsOf(line: string): readonly AgyLine[] {
  return line
    .split(LINE_START)
    .filter((part) => part.includes(STEP_UPDATE) && !part.includes(STEP_GOES_ON))
    .map((part): AgyLine => {
      const named = STEP_NAMED.exec(part)?.groups?.step;
      if (named === undefined) {
        return { kind: "ended", step: undefined };
      }
      return { kind: "ended", step: Number(named) };
    });
}

/**
 * What is left of a line that is no JSON record. The end of a step is told nowhere else to a session that waits on it:
 * `agy`, held in its `Stop` hook, writes nothing in the transcript.
 */
function brokenLinesOf(line: string): readonly AgyLine[] {
  const text = line.slice(0, BROKEN_SHOWN_CHARS);
  return [{ kind: "broken", text, isAwaited: AWAITED_EVENT.test(line) }, ...endedStepsOf(line)];
}

function readLine(line: string): readonly AgyLine[] {
  if (isGiveUpLine(line)) {
    const error: unknown = JSON.parse(line.slice(GAVE_UP.length));
    let record: JsonRecord | undefined;
    if (isJsonRecord(error)) {
      record = error;
    }
    const message =
      stringField(record, "short_error") ??
      stringField(record, "message") ??
      "Gemini ended this turn without a result.";
    return [{ kind: "gave_up", canRetry: record?.retryable === true, message }];
  }
  const record: unknown = JSON.parse(line);
  if (!isJsonRecord(record)) {
    return brokenLinesOf(line);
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
    return [{ kind: "ready", conversation, model: stringField(recordField(record, "init"), "model") }];
  }
  return [];
}

/** What a line says. One that is no JSON record says so, and takes no later line with it. */
function agyLinesOf(line: string): readonly AgyLine[] {
  try {
    return readLine(line);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return brokenLinesOf(line);
    }
    throw error;
  }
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

/** Whether `agy` would not start because the model does not take the effort asked for. */
function isEffortRefusal(message: string): boolean {
  return EFFORT_REFUSED.test(message);
}

/** Whether `agy` would not start because it has no such conversation. */
function isUnknownConversation(message: string): boolean {
  return UNKNOWN_CONVERSATION.test(message);
}

/** What a hook was run for; nothing for an event the session has no part in. */
function stopCause(payload: JsonRecord): NonNullable<AgyHookRun["termination"]> {
  const reason = stringField(payload, "terminationReason")
    ?.toUpperCase()
    .replace("EXECUTOR_TERMINATION_REASON_", "");
  if (payload.continuationActive === true) {
    return "other";
  }
  if (typeof payload.error === "string" && payload.error.length > 0) {
    return "failed";
  }
  switch (reason) {
    case "TERMINAL_CUSTOM_HOOK":
      return "custom_hook";
    case "USER_CANCELED":
      return "cancelled";
    case "NO_TOOL_CALL":
      return "natural";
    case undefined:
    case "":
      return "absent";
    default:
      return "other";
  }
}

function hookRunOf(
  hook: Pick<AgyHookRun, "answer" | "gone"> & { readonly payload: JsonRecord },
): AgyHookRun | undefined {
  const { payload, answer, gone } = hook;
  const event = stringField(payload, "hookEventName");
  const conversation = stringField(payload, "conversationId");
  if (!isHookEvent(event) || conversation === undefined) {
    return undefined;
  }
  return {
    event,
    conversation,
    root: stringField(payload, "rootConversationId") ?? conversation,
    process: stringField(payload, "agyProcess"),
    call: callOf(payload),
    step: numberField(payload, "stepIdx"),
    isIdle: payload.fullyIdle === true,
    ...(event === "Stop" && { termination: stopCause(payload) }),
    gone,
    answer,
  };
}

export {
  agyLinesOf,
  hookRunOf,
  isEffortRefusal,
  isGiveUpLine,
  isPipeLine,
  isUnknownConversation,
  messageLineOf,
  messageTextOf,
  pipeArgsOf,
};
