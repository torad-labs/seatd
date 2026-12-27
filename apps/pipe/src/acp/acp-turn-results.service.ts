import type { JsonValue } from "./acp.types.ts";
import { toolResultBlockOf, toolResultFrame } from "./acp-frames.policy.ts";
import { hasBoundSubagentConversation } from "./acp-subagent-bindings.service.ts";
import { conversationIdFromUpdate } from "./acp-subagent-transcript.policy.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { closeMessage } from "./acp-turn-stream.service.ts";
import { recordTranscript } from "./acp-turn-transcript.service.ts";

/*
 * A tool call's result as the turn drawer shows it (`acp-turn.service.ts`): drawn once for each call, and held back
 * for a subagent whose spawn `agy` answered while the subagent itself runs on.
 */

function emitToolResultFrame(
  state: DrawerState,
  toolCallId: string,
  options: { readonly text: string; readonly isError: boolean },
): void {
  if (state.settledToolUses.has(toolCallId)) {
    // A result can come before its call, which is then answered already.
    state.unansweredToolUses.delete(toolCallId);
    return;
  }
  state.settledToolUses.add(toolCallId);
  closeMessage(state, "tool_use");
  // An interrupted call may be given a synthetic closing frame. Only a paired, actual
  // result can confirm an MCP connection or supply a widget.
  let app: ReturnType<DrawerState["apps"]["take"]>;
  if (state.unansweredToolUses.has(toolCallId) && !state.answeredAtTurnEnd.has(toolCallId)) {
    app = state.apps.take(toolCallId, options);
  }
  state.deps.onTurnOutput?.({
    kind: "tool-result",
    call: toolCallId,
    ...options,
    app,
    isUnpaired: !state.unansweredToolUses.has(toolCallId),
  });
  const toolResult = app && { content: app.content, ...app.mcpMeta };
  const content: readonly JsonValue[] = [toolResultBlockOf(toolCallId, options)];
  const uuid = state.deps.uuid();
  state.deps.writeLine(toolResultFrame(state.deps.owner.sessionId, content, { uuid, toolResult }));
  state.unansweredToolUses.delete(toolCallId);
  if (!state.compactedToolUses.delete(toolCallId)) {
    recordTranscript(
      state,
      {
        kind: "user",
        uuid,
        mcpMeta: app?.mcpMeta,
        toolUseResult: app?.content,
        message: { role: "user", content },
      },
      "tool result",
    );
  }
}

function canTrackAsyncSubagent(state: DrawerState, toolCallId: string, text: string): boolean {
  const isErrorText = text.trim().length > 0 && conversationIdFromUpdate({ rawOutput: text }) === undefined;
  if (isErrorText && !state.authoritativeSubagentTasks.has(toolCallId)) {
    return false;
  }
  return hasBoundSubagentConversation(state, toolCallId) || state.subagentWatchers.has(toolCallId);
}

function keepLocalAgentAlive(
  state: DrawerState,
  toolCallId: string,
  options: { readonly status: string; readonly text: string; readonly isOutsideTurn: boolean },
): boolean {
  const tracked = state.trackedTasks.get(toolCallId);
  if (tracked?.taskType !== "local_agent" || options.status !== "completed") {
    return false;
  }
  if (
    options.isOutsideTurn &&
    state.settledToolUses.has(toolCallId) &&
    !state.answeredAtTurnEnd.has(toolCallId)
  ) {
    return true;
  }
  if (!canTrackAsyncSubagent(state, toolCallId, options.text)) {
    return false;
  }
  if (options.isOutsideTurn) {
    state.settledToolUses.add(toolCallId);
  } else {
    let spawnText = options.text;
    if (spawnText.length === 0) {
      spawnText = "Subagent running in background";
    }
    emitToolResultFrame(state, toolCallId, { text: spawnText, isError: false });
  }
  return true;
}

/** Closes the open message mid-turn without ever emitting `end_turn` (only `finishTurn` emits `end_turn`). */
function flushOpenMessage(state: DrawerState, stopReason: "pause_turn" | "tool_use"): void {
  let resolvedReason: "pause_turn" | "tool_use" = stopReason;
  if (state.messageBlocks.some((block) => block.type === "tool_use")) {
    resolvedReason = "tool_use";
  }
  if (state.messageId !== undefined) {
    closeMessage(state, resolvedReason);
    state.deps.onTurnOutput?.({ kind: "message-end" });
  }
}

export { emitToolResultFrame, flushOpenMessage, keepLocalAgentAlive };
