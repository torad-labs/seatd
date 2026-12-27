import type { TurnUsage } from "../../acp/acp.types.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgentAnswer, AgyNews } from "../../acp/agy-connection.types.ts";
import type { AgyAnswer, AgyCall, AgyEvent, AgyMessageAnswer } from "./agy-pipe.types.ts";

/* What the driver of `agy`'s pipe tells, as the session's drawer and its turns read it. */

const QUESTION = "ask_question";
/** What a call does, for the tools whose name alone gives them no card. */
const KINDS: ReadonlyMap<string, string> = new Map([
  ["run_command", "execute"],
  ["view_file", "read"],
  ["grep_search", "search"],
  ["read_url_content", "fetch"],
  ["write_to_file", "edit"],
  ["replace_file_content", "edit"],
  ["multi_replace_file_content", "edit"],
]);

function callRecordOf(call: AgyCall): JsonRecord {
  return {
    sessionUpdate: "tool_call",
    toolCallId: call.id,
    name: call.name,
    title: call.name,
    kind: KINDS.get(call.name) ?? "other",
    rawInput: call.input,
    status: "pending",
  };
}

function textUpdateOf(kind: string, text: string): JsonRecord {
  return { sessionUpdate: kind, content: { type: "text", text } };
}

function usageRecordOf(usage: TurnUsage): JsonRecord {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheCreationInputTokens: usage.cacheCreationInputTokens,
    cacheReadInputTokens: usage.cacheReadInputTokens,
  };
}

function updateOf(
  event: Exclude<AgyEvent, { readonly kind: "ask" | "withdrawn" | "calls_over" }>,
): JsonRecord {
  if (event.kind === "text") {
    return textUpdateOf("agent_message_chunk", event.text);
  }
  if (event.kind === "thinking") {
    return textUpdateOf("agent_thought_chunk", event.text);
  }
  if (event.kind === "call") {
    return callRecordOf(event.call);
  }
  if (event.kind === "usage") {
    return { sessionUpdate: "usage_update", ...usageRecordOf(event.usage) };
  }
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: event.id,
    status: event.status,
    rawOutput: event.text,
  };
}

function newsOf(event: AgyEvent): AgyNews {
  if (event.kind === "withdrawn" || event.kind === "calls_over") {
    return event;
  }
  if (event.kind !== "ask") {
    return { kind: "update", update: updateOf(event) };
  }
  const { call } = event;
  if (call.name === QUESTION) {
    return { kind: "question", id: call.id, call: callRecordOf(call) };
  }
  return { kind: "ask", id: call.id, call: callRecordOf(call), subagent: event.subagent };
}

function endingOf(answer: AgyAnswer): AgentAnswer {
  if (answer.kind === "done") {
    return { kind: "result", result: { stopReason: "end_turn", usage: usageRecordOf(answer.usage) } };
  }
  if (answer.kind === "stopped") {
    return { kind: "result", result: { stopReason: "cancelled" } };
  }
  if (answer.kind === "failed") {
    return { kind: "refused", message: answer.message, canRetry: answer.canRetry };
  }
  return { kind: "ended" };
}

/** How the turn the message went in ended. */
function answerOf(answer: AgyMessageAnswer): AgentAnswer {
  if (answer.isUngiven === true) {
    return { ...endingOf(answer), isUngiven: true };
  }
  return endingOf(answer);
}

export { answerOf, newsOf };
