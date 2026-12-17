import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import type { CodexState } from "./codex.types.ts";
import { codexPhaseOf } from "./codex-send-now.service.ts";
import { interruptCodexTurn } from "./codex-session-controls.service.ts";
import {
  type StopDecision,
  stopDecisionOf,
  type WithdrawDecision,
  withdrawDecisionOf,
} from "./codex-stop.policy.ts";

/*
 * The person's Stop, and a withdrawn message's owed stop, done as `codex-stop.policy.ts` decides from the phase the
 * session is in.
 */

const STOP_EFFECTS = readerOf<StopDecision, (state: CodexState) => void>(
  namingEvery<StopDecision, (state: CodexState) => void>()([
    ["stop-running", interruptCodexTurn],
    [
      "stop-when-started",
      (state: CodexState): void => {
        if (state.inFlight !== undefined) {
          state.inFlight.isStopAsked = true;
        }
      },
    ],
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
