import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import type { SendNowPhase } from "./codex-send-now.policy.ts";

/*
 * What the person's Stop (`interrupt`) does on a Codex session, and what withdrawing a waiting message
 * (`cancel_async_message`) does to a stop Send now owed for it, by the phase the session is in
 * (`codex-send-now.policy.ts`). Every phase has a row in each table (`namingEvery`).
 *
 * Stop:
 * - `stop-running`: a person's turn runs on Codex, and it is stopped (`turn/interrupt`, sent once Codex has said
 *   `turn/started` for the turn, which it takes no stop before: `codex-interrupt.service.ts`); it ends cancelled.
 * - `end-before-turn`: a person's message is being prepared (Codex starting, the moment before its
 *   turn), and no turn of its own exists to stop. It ends cancelled at once, in the same pass, and its own turn is never
 *   started (`turn/start` is never sent for it), so Codex never begins on a message the person stopped. The stopped
 *   message is given to Codex at the start of the next message's turn, marked stopped as Claude Code marks one
 *   (`codex-turn.service.ts`), so Codex's conversation holds what Desktop shows. While Codex is restarted with no
 *   message in hand, it is the next waiting message that ends so: it is the one the person sees being prepared. Another
 *   Stop before that restart is over ends no other, as it ends no other while Codex is started for a message.
 * - `nothing-running`: no person's turn is running or being prepared (before `initialize`, while the ended turn is
 *   recorded, after the message being prepared was stopped or withdrawn, after one waiting for a restart was stopped,
 *   while a request is served, or idle). Stop is answered and changes nothing; waiting messages stay.
 *
 * A withdrawal:
 * - `drop-owed-stop`: the message being given to Codex owes a stop for the withdrawn message, because Codex has not
 *   started its turn yet (it is prepared, or Codex has not said `turn/started`); it no longer does, unless a Stop or
 *   another Send now still asks for it. Once Codex starts the turn, the owed stop is sent, and taking it back is too
 *   late.
 * - `nothing-owed`: no stop is owed in this phase, so withdrawing the message changes only the queue.
 */

type StopDecision = "stop-running" | "end-before-turn" | "nothing-running";
type WithdrawDecision = "drop-owed-stop" | "nothing-owed";

const STOPS = readerOf<SendNowPhase, StopDecision>(
  namingEvery<SendNowPhase, StopDecision>()([
    ["not-initialized", "nothing-running"],
    ["codex-starting", "end-before-turn"],
    ["before-turn", "end-before-turn"],
    ["user-turn-running", "stop-running"],
    ["after-turn", "nothing-running"],
    ["codex-restarting", "end-before-turn"],
    ["idle-with-queue", "nothing-running"],
    ["idle-empty", "nothing-running"],
  ]),
);

const WITHDRAWS = readerOf<SendNowPhase, WithdrawDecision>(
  namingEvery<SendNowPhase, WithdrawDecision>()([
    ["not-initialized", "nothing-owed"],
    ["codex-starting", "drop-owed-stop"],
    ["before-turn", "drop-owed-stop"],
    ["user-turn-running", "drop-owed-stop"],
    ["after-turn", "nothing-owed"],
    ["codex-restarting", "nothing-owed"],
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
