import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import type { SendNowPhase } from "./codex-send-now.policy.ts";

/*
 * What the person's Stop (`interrupt`) does on a Codex session, and what withdrawing a waiting message
 * (`cancel_async_message`) does to a stop Send now owed for it, by the phase the session is in
 * (`codex-send-now.policy.ts`). Every phase has a row in each table (`namingEvery`).
 *
 * Stop:
 * - `stop-running`: a person's turn runs on Codex, and it is stopped (`turn/interrupt`); it ends cancelled.
 * - `stop-when-started`: a person's message is being prepared (Codex starting, its silent handoff, the moment before its
 *   turn), and no turn of its own exists to stop. It is stopped as soon as its own turn starts, never its handoff, which
 *   would end it as an error and leave the conversation unhanded; it ends cancelled.
 * - `nothing-running`: no person's turn is running or being prepared (before `initialize`, while the ended turn is
 *   recorded, while a request is served, or idle). Stop is answered and changes nothing; waiting messages stay.
 *
 * A withdrawal:
 * - `drop-owed-stop`: the message being prepared owes a stop for the withdrawn message; it no longer does, unless a
 *   Stop or another Send now still asks for it.
 * - `nothing-owed`: no stop is owed in this phase. A Send now while a turn runs stopped it at once, and a stopped turn
 *   cannot be resumed, so withdrawing the message then changes only the queue.
 */

type StopDecision = "stop-running" | "stop-when-started" | "nothing-running";
type WithdrawDecision = "drop-owed-stop" | "nothing-owed";

const STOPS = readerOf<SendNowPhase, StopDecision>(
  namingEvery<SendNowPhase, StopDecision>()([
    ["not-initialized", "nothing-running"],
    ["codex-starting", "stop-when-started"],
    ["handoff-running", "stop-when-started"],
    ["before-turn", "stop-when-started"],
    ["user-turn-running", "stop-running"],
    ["after-turn", "nothing-running"],
    ["idle-with-queue", "nothing-running"],
    ["idle-empty", "nothing-running"],
  ]),
);

const WITHDRAWS = readerOf<SendNowPhase, WithdrawDecision>(
  namingEvery<SendNowPhase, WithdrawDecision>()([
    ["not-initialized", "nothing-owed"],
    ["codex-starting", "drop-owed-stop"],
    ["handoff-running", "drop-owed-stop"],
    ["before-turn", "drop-owed-stop"],
    ["user-turn-running", "nothing-owed"],
    ["after-turn", "nothing-owed"],
    ["idle-with-queue", "nothing-owed"],
    ["idle-empty", "nothing-owed"],
  ]),
);

function stopDecisionOf(phase: SendNowPhase): StopDecision {
  return STOPS(phase);
}

function withdrawDecisionOf(phase: SendNowPhase): WithdrawDecision {
  return WITHDRAWS(phase);
}

export type { StopDecision, WithdrawDecision };
export { stopDecisionOf, withdrawDecisionOf };
