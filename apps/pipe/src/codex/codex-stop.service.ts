import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { resultFrame } from "../acp/acp-frames.policy.ts";
import type { CodexState } from "./codex.types.ts";
import { stopRunningTurn } from "./codex-interrupt.service.ts";
import { codexPhaseOf } from "./codex-send-now.service.ts";
import {
  type StopDecision,
  stopDecisionOf,
  type WithdrawDecision,
  withdrawDecisionOf,
} from "./codex-stop.policy.ts";
import { stoppedOf } from "./codex-stopped.service.ts";

/*
 * The person's Stop, and a withdrawn message's owed stop, done as `codex-stop.policy.ts` decides from the phase the
 * session is in.
 */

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

const WITHDRAW_EFFECTS = readerOf<WithdrawDecision, (state: CodexState, uuid: string) => void>(
  namingEvery<WithdrawDecision, (state: CodexState, uuid: string) => void>()([
    [
      "drop-owed-stop",
      (state: CodexState, uuid: string): void => {
        state.inFlight?.sentNowAhead.delete(uuid);
      },
    ],
    ["nothing-owed", (): void => undefined],
  ]),
);

/** The person pressed Stop. */
function stopCodexTurn(state: CodexState): void {
  STOP_EFFECTS(stopDecisionOf(codexPhaseOf(state)))(state);
}

/** The person withdrew waiting message `uuid`, so a stop Send now owed for it is owed no longer. */
function withdrawSentNow(state: CodexState, uuid: string): void {
  WITHDRAW_EFFECTS(withdrawDecisionOf(codexPhaseOf(state)))(state, uuid);
}

export { stopCodexTurn, withdrawSentNow };
