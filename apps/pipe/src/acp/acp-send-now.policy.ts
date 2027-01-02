import { namingEvery, readerOf } from "./acp-every-name.policy.ts";
import type {
  SendNowDecision,
  SendNowPair,
  SendNowPhase,
  SendNowPosition,
  SendNowRows,
} from "./acp-send-now.types.ts";

/*
 * What Desktop's Send now (`update_queued_message`, priority "now") does on an `agy` session, decided by the phase the
 * session is in and where the named message stands. Every pair has one row (`namingEvery`), so a phase or a position
 * added later does not compile until each of its pairs is decided. `applied` is given only where the message goes
 * next and, while work runs, that work is stopped for it in the turn Send now was pressed in; anywhere that cannot be
 * kept, the answer is `too_late` and nothing moves, so the answer and the effect always agree. When the person presses
 * does not change what it does: a message already on its way to `agy` as they press is work about to run, so Send now
 * on another decides as it would a moment later, once that work runs, and a stop it owes that work is made as the
 * work's turn starts. The session decides by these rows unless it is given others (`sendNowRows`), which only a
 * test of the Send now checker does (`acp-session-send-now-given-back.service.test.ts`).
 *
 * Phases:
 * - `idle`: no turn runs;
 * - `busy`: a turn is in progress (`isTurnInProgress`, `acp-turn-progress.service.ts`, the one definition a Stop reads
 *   too): Desktop's turn, one `agy` began itself, a prompt it still holds, or a message given to `agy` until Desktop
 *   has its result; or, for Send now on a message waiting in the queue, the runner has taken another for `agy` (a
 *   message no Stop or withdrawal reached, while `agy` opens or the runner waits for it), whose turn is about to run.
 * Positions of the named message, once moved ahead of the messages waiting before it, never past a barrier
 * (`sendNowBarrierOf`: a mode change it waits for, a change of model or effort still waiting its turn, a message a
 * Stop reached; a change already on its way to `agy` moves ahead with it):
 * - `free`: it is the next message `agy` is given, and nothing holds it;
 * - `behind-mode`: it is the next message, held only by a mode change the session itself is waiting on;
 * - `behind-waiting-mode-then-hooks`: it is the next message, held by a mode change that cannot begin until the work
 *   running ends, since something served only in its turn waits in the queue ahead of it (a request such as a rename,
 *   or a message a Stop or a withdrawal reached), and its UserPromptSubmit hooks, which run only once that change is
 *   in, still have to admit it;
 * - `behind-sent-mode-then-hooks`: the same, but the change begins while that work runs (it was sent to `agy`, or
 *   nothing ahead of it waits for the work's end, so it begins as the work's turn starts), and the hooks then decide
 *   while the work still runs;
 * - `hooks-deciding`: it is the next message, and its UserPromptSubmit hooks are deciding whether it may run;
 * - `behind-message`: stop active work and promote within this message's settings, preserving earlier settings;
 * - `blocked`: its hooks refused it, so it never runs;
 * - `taken`: the runner took it for `agy` and waits for `agy` to open or for its mode, and no message sent now waits to
 *   go before it: it is already next, so nothing moves;
 * - `not-waiting`: this session no longer holds it waiting: `agy` was given it, a Stop or a withdrawal reached it, it
 *   is not the person's, or it was never sent here.
 * Decisions, and Desktop's answer to each:
 * - `next`: it becomes the next message `agy` is given, and nothing runs to be stopped: `applied`;
 * - `next-stop-running`: it becomes next, and the running work is stopped for it at once, or a taken message's turn as
 *   it starts, unless it yields first: `applied`;
 * - `next-stop-when-admitted`: it becomes next, and the work it was pressed during (the running work, or the message
 *   the runner had taken) is stopped once its hooks admit it and that work runs, if it has not ended; work begun later
 *   is not stopped (`stopsFor`): `applied`;
 * - `too-late`: nothing changes: `too_late`.
 * A message held behind a mode change that cannot begin until the work it was pressed during ends, and its hooks,
 * stops that work so the change and then its hooks can run. Admission is still required. A mode change merely
 * still queued is not that: one nothing ahead holds begins as the work's turn starts (`releaseReadyHead`).
 */

const SEND_NOW_ROWS: SendNowRows = namingEvery<SendNowPair, SendNowDecision>()([
  ["idle:free", "next"],
  ["idle:behind-mode", "next"],
  ["idle:behind-waiting-mode-then-hooks", "next"],
  ["idle:behind-sent-mode-then-hooks", "next"],
  ["idle:hooks-deciding", "next"],
  ["idle:behind-message", "next"],
  ["idle:taken", "next"],
  ["idle:blocked", "too-late"],
  ["idle:not-waiting", "too-late"],

  ["busy:free", "next-stop-running"],
  ["busy:behind-mode", "next-stop-running"],
  ["busy:behind-waiting-mode-then-hooks", "next-stop-running"],
  ["busy:behind-sent-mode-then-hooks", "next-stop-when-admitted"],
  ["busy:hooks-deciding", "next-stop-when-admitted"],
  ["busy:behind-message", "next-stop-running"],
  ["busy:taken", "next-stop-running"],
  ["busy:blocked", "too-late"],
  ["busy:not-waiting", "too-late"],
]);
const DECISIONS = readerOf<SendNowPair, SendNowDecision>(SEND_NOW_ROWS);

/** What Send now does at `position` in `phase`, by `rows`: this table's unless the session was given others. */
function sendNowDecisionOf(
  phase: SendNowPhase,
  position: SendNowPosition,
  rows: SendNowRows = SEND_NOW_ROWS,
): SendNowDecision {
  let decide = DECISIONS;
  if (rows !== SEND_NOW_ROWS) {
    decide = readerOf<SendNowPair, SendNowDecision>(rows);
  }
  return decide(`${phase}:${position}`);
}

export { SEND_NOW_ROWS, sendNowDecisionOf };
