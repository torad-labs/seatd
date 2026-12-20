import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import {
  EMPTY_USAGE,
  hasNonZeroUsage,
  type PromptUsage,
  stopReasonOf,
  unusableReasonOf,
  usageOfPromptResult,
} from "./acp-control.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { errorResultFrame } from "./acp-frames.policy.ts";
import { persistInboxDrop } from "./acp-inbox-cancel.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { contextUsedOf, noteStepUsage } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { settleSteersAtTurnEnd } from "./acp-steer-read.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

/* A Desktop turn's result: its usage, and the result line that ends the turn for Desktop. */

/** The message the action runner has taken got its result: a Stop from now on is no longer its turn's. */
function noteAnswered(state: AcpSessionState, uuid: string): void {
  if (state.dispatching?.entry.uuid === uuid) {
    state.dispatching.phase = "answered";
  }
}

async function resolveTurnUsage(
  state: AcpSessionState,
  live: LiveSession,
  result: JsonRecord,
): Promise<PromptUsage> {
  const fromAcp = usageOfPromptResult(result);
  if (fromAcp.promptTokens !== undefined || hasNonZeroUsage(fromAcp.usage)) {
    state.lastUsage = fromAcp.usage;
    return fromAcp;
  }
  const fromTranscript = await state.deps.readAgyUsage?.(live.acpSessionId).catch((error: unknown) => {
    state.deps.log(`seatd-pipe: could not read agy turn usage: ${describeError(error)}`);
  });
  if (fromTranscript !== undefined && hasNonZeroUsage(fromTranscript)) {
    noteStepUsage(state, fromTranscript);
    return { usage: fromTranscript };
  }
  return fromAcp;
}

/** Ends the turn: its result, unless its message is the next turn again (`settleSteersAtTurnEnd`); false then. */
async function endPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly answer: AcpAnswer; readonly uuid: string; readonly durationMs: number },
): Promise<boolean> {
  const { answer, durationMs } = options;
  // What was given in the turn is shown, or run next, before the result says the turn ended. A message given again
  // that `agy` let go of unread once more is not answered: it is the next turn, and its result comes with that.
  if (settleSteersAtTurnEnd(state, live, { answer, uuid: options.uuid })) {
    noteAnswered(state, options.uuid);
    return false;
  }
  const window = state.contextWindowOverride ?? live.roster.contextWindow;
  if (answer.kind === "result") {
    live.drawer.endTurn({
      userMessageUuid: options.uuid,
      stopReason: stopReasonOf(answer.result),
      error: undefined,
      durationMs,
      ...(await resolveTurnUsage(state, live, answer.result)),
      contextTokens: contextUsedOf(state),
      model: state.currentModel,
      window,
    });
    noteAnswered(state, options.uuid);
    return true;
  }
  let detail = live.connection.lastWords();
  if (detail.length === 0) {
    detail = state.unusableReason ?? "";
  }
  live.drawer.endTurn({
    userMessageUuid: options.uuid,
    stopReason: undefined,
    error: unusableReasonOf(answer, detail),
    durationMs,
    usage: EMPTY_USAGE,
    model: state.currentModel,
    window,
  });
  noteAnswered(state, options.uuid);
  return true;
}

async function reportUnavailableTurn(
  state: AcpSessionState,
  entry: QueuedUserAction,
  options: { readonly pending: InboxPrompt | undefined },
): Promise<void> {
  const { pending } = options;
  const sessionId = state.resumeSessionId ?? state.earlySessionId;
  if (pending !== undefined) {
    state.steer.inboxPrompts.delete(entry.uuid);
    await persistInboxDrop(state, { live: undefined, uuid: entry.uuid, reason: "inbox_rejected" });
  }
  if (entry.peerDelivery !== undefined) {
    entry.peerDelivery.drop(state.unusableReason ?? "agy is unavailable");
    return;
  }
  if (!state.isClosed) {
    state.deps.writeLine(
      errorResultFrame(
        // The session the seat last ran, once one opened; until then the one it was started as.
        { sessionId, uuid: () => state.deps.uuid() },
        state.unusableReason ?? "agy is unavailable",
        entry.uuid,
      ),
    );
  }
}

export { endPromptTurn, reportUnavailableTurn };
