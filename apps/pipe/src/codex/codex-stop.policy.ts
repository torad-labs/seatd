import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";

/*
 * What the person's Stop (`interrupt`) does on a Codex session, by the phase the session is in. Every phase has a row
 * (`namingEvery`).
 *
 * Phases:
 * - `not-initialized`: `initialize` is not answered, and no message is being given to Codex;
 * - `codex-starting`: a message has been taken off the queue and Codex is being started, or restarted, for it;
 * - `before-turn`: that message's Codex is open and its own turn has not started;
 * - `user-turn-running`: a message's own turn runs on Codex;
 * - `after-turn`: that turn has ended and is being recorded, so the next message is about to be given to Codex;
 * - `codex-restarting`: no message is being given to Codex, which is restarted for a change to what it is started with
 *   (`codex-restart.service.ts`), a message waits for that, and none was stopped meanwhile;
 * - `idle-with-queue`: otherwise, no message is being given to Codex, and requests or messages wait (a request may be served);
 * - `idle-empty`: no message is being given to Codex, and nothing waits.
 *
 * Decisions:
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
 */

type CodexPhase =
  | "not-initialized"
  | "codex-starting"
  | "before-turn"
  | "user-turn-running"
  | "after-turn"
  | "codex-restarting"
  | "idle-with-queue"
  | "idle-empty";
type StopDecision = "stop-running" | "end-before-turn" | "nothing-running";

const stopDecisionOf = readerOf<CodexPhase, StopDecision>(
  namingEvery<CodexPhase, StopDecision>()([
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

export type { CodexPhase, StopDecision };
export { stopDecisionOf };
