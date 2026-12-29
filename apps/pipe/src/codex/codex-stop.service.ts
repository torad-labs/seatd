import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { resultFrame } from "../acp/acp-frames.policy.ts";
import type { CodexState } from "./codex.types.ts";
import { stopRunningTurn } from "./codex-interrupt.service.ts";
import { type CodexPhase, type StopDecision, stopDecisionOf } from "./codex-stop.policy.ts";
import { stoppedOf } from "./codex-stopped.service.ts";

/*
 * The person's Stop, done as `codex-stop.policy.ts` decides from the phase the session is in, and the taking back of
 * the stop a message sent now owes.
 */

function codexPhaseOf(state: CodexState): CodexPhase {
  const { inFlight } = state;
  if (inFlight?.stage === "turn") {
    return "user-turn-running";
  }
  // A message stopped or withdrawn while it was prepared has had its answer.
  if (inFlight?.stage === "after-turn" || inFlight?.stage === "stopped" || inFlight?.stage === "withdrawn") {
    return "after-turn";
  }
  if (inFlight !== undefined && state.live === undefined) {
    return "codex-starting";
  }
  if (inFlight !== undefined) {
    return "before-turn";
  }
  if (!state.hasAnsweredInitialize) {
    return "not-initialized";
  }
  if (state.restarting?.isStopTaken === false && state.queued.some((entry) => entry.kind === "user")) {
    return "codex-restarting";
  }
  if (state.queued.length > 0) {
    return "idle-with-queue";
  }
  return "idle-empty";
}

/**
 * Takes the next waiting message off the queue, to be recorded as stopped once the restarted Codex is open. One restart
 * ends one message so.
 */
function stopNextWaiting(state: CodexState): string | undefined {
  const next = state.queued.find((entry) => entry.kind === "user");
  if (next === undefined) {
    return undefined;
  }
  state.queued.splice(state.queued.indexOf(next), 1);
  state.restarting = { isStopTaken: true };
  state.stoppedUnrecorded.push(stoppedOf(next, false));
  return next.uuid;
}

/** The message being prepared, or else the next one waiting for a restart, ends cancelled and is given no turn. */
function endBeforeTurn(state: CodexState): void {
  const { inFlight } = state;
  if (inFlight !== undefined) {
    inFlight.stage = "stopped";
  }
  const uuid = inFlight?.uuid ?? stopNextWaiting(state);
  if (uuid === undefined) {
    return;
  }
  state.deps.writeLine(
    resultFrame(
      // The session the seat last ran, once one opened; until then the one it was started as.
      { sessionId: state.resumeSessionId ?? state.earlySessionId, uuid: () => state.deps.uuid() },
      {
        userMessageUuid: uuid,
        stopReason: "cancelled",
        error: undefined,
        durationMs: 0,
        usage: EMPTY_USAGE,
        model: state.currentModel,
        window: state.contextWindow,
      },
    ),
  );
}

const STOP_EFFECTS = readerOf<StopDecision, (state: CodexState) => void>(
  namingEvery<StopDecision, (state: CodexState) => void>()([
    ["stop-running", stopRunningTurn],
    ["end-before-turn", endBeforeTurn],
    ["nothing-running", (): void => undefined],
  ]),
);

/** The person pressed Stop. */
function stopCodexTurn(state: CodexState): void {
  STOP_EFFECTS(stopDecisionOf(codexPhaseOf(state)))(state);
}

/**
 * The person withdrew waiting message `uuid`, so the stop Send now owed for it is taken back, unless a Stop or another
 * Send now still asks for it.
 */
function withdrawSentNow(state: CodexState, uuid: string): void {
  state.inFlight?.sentNowAhead.delete(uuid);
}

export { stopCodexTurn, withdrawSentNow };
