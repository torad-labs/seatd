import type { JsonRecord } from "./acp.types.ts";
import { toolResultTextOf } from "./acp-control.policy.ts";
import type { HookEvent } from "./acp-hook-edge.types.ts";
import { postToolPayload, preToolPayload, stopPayload } from "./acp-hook-payload.policy.ts";
import { hooksOf } from "./acp-hook-runs.service.ts";
import { POST_TOOL_USE_FAILURE } from "./acp-hook-settings.policy.ts";
import { observe, payloadBaseOf } from "./acp-hooks.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { sessionCardServerNamesOf } from "./acp-mcp.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";

/*
 * The hooks that observe `agy`: PreToolUse when it starts a tool call, PostToolUse (or PostToolUseFailure) when the
 * call settles, in a Desktop turn and in one the wakeups draw between them alike; and Stop at a Desktop turn's end, told
 * the turn's last assistant text. A call still open when the turn ends gets its PostToolUse then, with the text the
 * drawer answers it with, as Splice's translator ended each open call's foreground activity at the turn's end, so a
 * PreToolUse never goes unpaired. None can stop `agy`: it runs its own tools, and a Stop hook's block, which in
 * Claude Code sends the model back to work, is not mapped.
 */

const TERMINAL_TOOL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);
/** What the drawer answers a call the turn ended on (`acp-turn.service.ts`). */
const UNFINISHED_CALL_TEXT = "The turn ended while agy was still running this call.";

function observeToolStart(state: AcpSessionState, update: JsonRecord, toolCallId: string): void {
  const found = hooksOf(state);
  if (found === undefined || found.session.openTools.has(toolCallId)) {
    return;
  }
  const card = toolCardOf(update, sessionCardServerNamesOf(state.lastParsedMcp, state.ownMcpServers));
  found.session.openTools.set(toolCallId, card);
  const base = payloadBaseOf(state, found.hooks);
  observe(state, "PreToolUse", { subject: card.name, stdin: preToolPayload(base, { id: toolCallId, card }) });
}

function observeToolEnd(state: AcpSessionState, update: JsonRecord, toolCallId: string): void {
  const found = hooksOf(state);
  const status = stringField(update, "status") ?? "";
  const card = found?.session.openTools.get(toolCallId);
  if (found === undefined || card === undefined || !TERMINAL_TOOL_STATUSES.has(status)) {
    return;
  }
  found.session.openTools.delete(toolCallId);
  const isFailed = status !== "completed";
  let event: HookEvent = "PostToolUse";
  if (isFailed) {
    event = POST_TOOL_USE_FAILURE;
  }
  const base = payloadBaseOf(state, found.hooks);
  const text = toolResultTextOf(update);
  observe(state, event, {
    subject: card.name,
    stdin: postToolPayload(base, { id: toolCallId, card, text, isFailed }),
  });
}

/** A tool update from `agy`: its PreToolUse when it starts (a call that arrives already settled gets both). */
function observeToolUpdate(state: AcpSessionState, update: JsonRecord): void {
  const toolCallId = stringField(update, "toolCallId");
  const kind = stringField(update, "sessionUpdate");
  if (toolCallId === undefined || (kind !== "tool_call" && kind !== "tool_call_update")) {
    return;
  }
  if (kind === "tool_call") {
    observeToolStart(state, update, toolCallId);
  }
  observeToolEnd(state, update, toolCallId);
}

/** Notes the turn's assistant text as `agy` streams it, for Stop's `last_assistant_message`. */
function observeTurnText(state: AcpSessionState, update: JsonRecord): void {
  if (state.deps.hooks === undefined) {
    return;
  }
  const kind = stringField(update, "sessionUpdate");
  if (kind === "agent_message_chunk") {
    state.hookState.lastAssistantText += stringField(recordField(update, "content"), "text") ?? "";
  } else if (kind === "tool_call") {
    // What `agy` said before a tool call is not its last message.
    state.hookState.lastAssistantText = "";
  }
}

/** Stop at a turn's end, after PostToolUse for each call the turn left open, told the turn's last assistant text. */
function observeStop(state: AcpSessionState): void {
  const found = hooksOf(state);
  if (found === undefined) {
    return;
  }
  const { session } = found;
  const base = payloadBaseOf(state, found.hooks);
  for (const [id, card] of session.openTools) {
    const stdin = postToolPayload(base, { id, card, text: UNFINISHED_CALL_TEXT, isFailed: false });
    observe(state, "PostToolUse", { subject: card.name, stdin });
  }
  session.openTools.clear();
  const lastMessage = session.lastAssistantText.trim();
  session.lastAssistantText = "";
  observe(state, "Stop", { stdin: stopPayload(base, lastMessage) });
}

export { observeStop, observeToolUpdate, observeTurnText };
