import type { TurnEnd } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { resultFrame } from "./acp-frames.policy.ts";
import type { DrawerState } from "./acp-turn-drawer.types.ts";
import { queueRawTranscriptLine } from "./acp-turn-transcript.service.ts";

/** The one result of a turn that ended: what it used and what went wrong in it. */
function tellResult(state: DrawerState, end: TurnEnd): void {
  const { usage, model, window, durationMs, error } = end;
  state.deps.onTurnOutput?.({
    kind: "used",
    model,
    window,
    tokens: {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadInputTokens,
      cacheWritten: usage.cacheCreationInputTokens,
    },
    billed: end.promptTokens,
    context: end.contextTokens,
    durationMs,
    error,
  });
  // A failed turn can end on a tool result. Transcript readers don't see the live result frame,
  // and would otherwise still see a user record (working) after the session record is gone.
  if (error !== undefined && end.stopReason === undefined) {
    void queueRawTranscriptLine(
      state,
      JSON.stringify({
        type: "system",
        subtype: "turn_duration",
        sessionId: state.deps.owner.sessionId,
        timestamp: new Date(state.deps.now()).toISOString(),
        durationMs,
        userMessageUuid: end.userMessageUuid,
        error,
      }),
      { isRequired: true },
    ).catch((cause: unknown): void => {
      state.deps.log?.(`seatd-pipe: failed turn record could not be written: ${describeError(cause)}`);
    });
  }
  state.deps.writeLine(resultFrame(state.frameContext, end));
}

export { tellResult };
