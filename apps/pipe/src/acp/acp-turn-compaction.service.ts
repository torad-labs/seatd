import { compactBoundaryFrame, compactingStatusFrame, compactionLinesOf } from "./acp-compaction.policy.ts";
import type { Compaction } from "./acp-compaction.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { closeMessage, recordBlock } from "./acp-turn-stream.service.ts";
import { queueRawTranscriptLine } from "./acp-turn-transcript.service.ts";

/*
 * Ends the Claude transcript where `agy` compacted its own context, so both hold the same conversation. The
 * compaction is written the moment it is seen, never later: a boundary written after newer steps would cut those
 * steps out of what a model resuming the transcript reads. A message opened before `agy` began compacting is closed
 * before the boundary. One fact then decides each running tool call: a call whose message is written lies before
 * the boundary and is one `agy` no longer holds, so its result, when it comes, is shown and kept out of the
 * transcript, where it would be a result with no call. A message opened after `agy` began compacting is one it still
 * holds: what the transcript has of it is written again after the boundary, where its results will follow. A model
 * resuming the transcript reads from the last boundary, and there no result is without its call.
 *
 * What is written again goes by a message id of its own. A reader that resumes joins to each message every line of the
 * file with its id, also one before the boundary (Anthropic's Agent SDK does): under the first id the model would read
 * the words and the call twice.
 */

/** When `agy` began compacting, by the stamp it gave; now when it gave none. */
function cutoffOf(state: DrawerState, compaction: Compaction): number {
  return compaction.createdAtMs ?? state.deps.now();
}

function closeMessageDrawnBefore(state: DrawerState, cutoff: number): void {
  if (state.messageId === undefined || state.messageOpenedAt > cutoff) {
    return;
  }
  let stopReason = "pause_turn";
  if (state.messageBlocks.some((block) => block.type === "tool_use")) {
    stopReason = "tool_use";
  }
  closeMessage(state, stopReason);
}

/**
 * The calls of closed messages are before the boundary, and ones `agy` no longer holds: their results stay out of the
 * transcript. A call of the message still open is written after the boundary, and keeps its result.
 */
function forgetWrittenToolUses(state: DrawerState): void {
  const stillOpen = new Set<string>();
  if (state.messageId !== undefined) {
    for (const block of state.messageBlocks) {
      if (block.type === "tool_use" && typeof block.id === "string") {
        stillOpen.add(block.id);
      }
    }
  }
  for (const toolCallId of state.unansweredToolUses) {
    if (!stillOpen.has(toolCallId)) {
      state.unansweredToolUses.delete(toolCallId);
      state.compactedToolUses.add(toolCallId);
      state.deps.onTurnOutput?.({ kind: "tool-compacted", call: toolCallId });
    }
  }
}

/**
 * `agy` compacts before it answers this turn, which takes it a minute or more with nothing to draw: Desktop is told,
 * so the wait reads as a compaction and not as a session that stopped.
 */
function showCompacting(state: DrawerState): void {
  state.isCompactingShown = true;
  state.deps.onTurnOutput?.({ kind: "compaction", status: "started", tokensBefore: undefined });
  state.deps.writeLine(compactingStatusFrame(state.frameContext, "compacting"));
}

/** The compaction Desktop was told of is over: `agy` made it, or it drew or ended the turn without one seen. */
function endCompactingShown(state: DrawerState, outcome: "compacted" | "over"): void {
  if (!state.isCompactingShown) {
    return;
  }
  state.isCompactingShown = false;
  if (outcome === "over") {
    state.deps.onTurnOutput?.({ kind: "compaction", status: "over", tokensBefore: undefined });
  }
  state.deps.writeLine(compactingStatusFrame(state.frameContext, outcome));
}

/** The open message is one `agy` still holds: the transcript has it after the boundary too, under an id of its own. */
function writeOpenMessageAgain(state: DrawerState): void {
  if (state.messageBlocks.length === 0) {
    return;
  }
  state.writtenMessageId = `msg_${state.deps.uuid()}`;
  for (const block of state.messageBlocks) {
    recordBlock(state, state.writtenMessageId, block, null);
  }
}

/** `agy` compacted: the transcript ends there too, with `agy`'s summary as the start of what follows. */
function compactTranscript(state: DrawerState, compaction: Compaction): void {
  closeMessageDrawnBefore(state, cutoffOf(state, compaction));
  endCompactingShown(state, "compacted");
  state.deps.onTurnOutput?.({ kind: "compaction", status: "finished", tokensBefore: compaction.preTokens });
  forgetWrittenToolUses(state);
  const boundaryUuid = state.deps.uuid();
  const summaryUuid = state.deps.uuid();
  const lines = compactionLinesOf({
    owner: state.deps.owner,
    previousUuid: state.parentUuid,
    boundaryUuid,
    summaryUuid,
    timestamp: new Date(state.deps.now()).toISOString(),
    summary: compaction.summary,
    preTokens: compaction.preTokens,
  });
  for (const line of lines) {
    void queueRawTranscriptLine(state, line).catch((error: unknown): void => {
      state.deps.log?.(`seatd-pipe: compaction transcript write failed: ${describeError(error)}`);
    });
  }
  state.parentUuid = summaryUuid;
  writeOpenMessageAgain(state);
  state.deps.writeLine(compactBoundaryFrame(state.frameContext, compaction.preTokens));
}

export { compactTranscript, endCompactingShown, showCompacting };
