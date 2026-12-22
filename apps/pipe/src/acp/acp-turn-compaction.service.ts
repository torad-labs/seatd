import { compactBoundaryFrame, compactingStatusFrame, compactionLinesOf } from "./acp-compaction.policy.ts";
import type { Compaction } from "./acp-compaction.types.ts";
import { describeError } from "./acp-error.policy.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { closeMessage } from "./acp-turn-stream.service.ts";
import { queueRawTranscriptLine } from "./acp-turn-transcript.service.ts";

/*
 * Ends the Claude transcript where `agy` compacted its own context, so both hold the same conversation. The
 * compaction is written the moment it is seen, never later: a boundary written after newer steps would cut those
 * steps out of what a model resuming the transcript reads. A message opened before `agy` began compacting is closed
 * before the boundary; one opened since goes on after it with what is not finished yet. A call is written as it is
 * drawn, so every call still running lies before the boundary, and its result, when it comes, is shown and kept out of
 * the transcript, where it would be a result with no call. That holds for a call `agy` made after it compacted too,
 * when the compaction is seen later than the call: the model resuming then misses that one step, where a boundary with
 * its call on the other side could not be resumed at all. `agy` says that it compacted as it starts its next step, so
 * this is rare: of 1,650 compactions looked at, none had a call running.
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

/** The calls still running are all written, and so before the boundary: their results stay out of the transcript. */
function forgetRunningToolUses(state: DrawerState): void {
  for (const toolCallId of state.unansweredToolUses) {
    state.unansweredToolUses.delete(toolCallId);
    state.compactedToolUses.add(toolCallId);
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

/** `agy` compacted: the transcript ends there too, with `agy`'s summary as the start of what follows. */
function compactTranscript(state: DrawerState, compaction: Compaction): void {
  endCompactingShown(state, "compacted");
  state.deps.onTurnOutput?.({ kind: "compaction", status: "finished", tokensBefore: compaction.preTokens });
  closeMessageDrawnBefore(state, cutoffOf(state, compaction));
  forgetRunningToolUses(state);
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
  state.deps.writeLine(compactBoundaryFrame(state.frameContext, compaction.preTokens));
}

export { compactTranscript, endCompactingShown, showCompacting };
