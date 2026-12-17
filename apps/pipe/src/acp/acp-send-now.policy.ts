import { namingEvery, readerOf } from "./acp-every-name.policy.ts";

/*
 * What Desktop's Send now (`update_queued_message`, priority "now") does on an `agy` session, decided by the phase the
 * session is in and where the named message stands. Every pair has one row (`namingEvery`), so a phase or a position
 * added later does not compile until each of its pairs is decided. `applied` is given only where the message goes
 * next and, while work runs, that work is stopped for it in the turn Send now was pressed in; anywhere that cannot be
 * kept, the answer is `too_late` and nothing moves, so the answer and the effect always agree.
 *
 * Phases:
 * - `idle`: no turn runs;
 * - `busy`: work runs that Send now stops: Desktop's turn, one `agy` began itself, or a prompt it still holds.
 * Positions of the named message, once moved ahead of the messages waiting before it, never past a barrier
 * (`sendNowBarrierOf`: a mode change it waits for, a message a Stop reached):
 * - `free`: it is the next message `agy` is given, and nothing holds it;
 * - `behind-mode`: it is the next message, held only by a mode change the session itself is waiting on;
 * - `behind-mode-then-hooks`: it is the next message, held by a mode change, and its UserPromptSubmit hooks, which run
 *   only once that change is in, still have to admit it;
 * - `hooks-deciding`: it is the next message, and its UserPromptSubmit hooks are deciding whether it may run;
 * - `behind-message`: a message that will run still waits ahead of it, before the barrier it may not pass, or the
 *   runner has taken a message and is opening `agy` or waiting for it, which goes first;
 * - `blocked`: its hooks refused it, so it never runs;
 * - `not-waiting`: this session no longer holds it waiting: `agy` was given it, the runner took it, a Stop or a
 *   withdrawal reached it, it is not the person's, or it was never sent here.
 * Decisions, and Desktop's answer to each:
 * - `next`: it becomes the next message `agy` is given, and nothing runs to be stopped: `applied`;
 * - `next-stop-running`: it becomes next, and the running work is stopped for it at once: `applied`;
 * - `next-stop-when-admitted`: it becomes next, and the running work is stopped once its hooks admit it, if that work
 *   still runs then; work begun later is not stopped (`stopsFor`): `applied`;
 * - `too-late`: nothing changes: `too_late`.
 * A message held behind a mode change and its hooks cannot stop the work it was pressed during: the hooks run only once
 * the change is in, which needs that work's end.
 */

const PHASES = ["idle", "busy"] as const;
const POSITIONS = [
  "free",
  "behind-mode",
  "behind-mode-then-hooks",
  "hooks-deciding",
  "behind-message",
  "blocked",
  "not-waiting",
] as const;

type SendNowPhase = (typeof PHASES)[number];
type SendNowPosition = (typeof POSITIONS)[number];
type SendNowDecision = "next" | "next-stop-running" | "next-stop-when-admitted" | "too-late";
type Pair = `${SendNowPhase}:${SendNowPosition}`;

const DECISIONS = readerOf<Pair, SendNowDecision>(
  namingEvery<Pair, SendNowDecision>()([
    ["idle:free", "next"],
    ["idle:behind-mode", "next"],
    ["idle:behind-mode-then-hooks", "next"],
    ["idle:hooks-deciding", "next"],
    ["idle:behind-message", "too-late"],
    ["idle:blocked", "too-late"],
    ["idle:not-waiting", "too-late"],

    ["busy:free", "next-stop-running"],
    ["busy:behind-mode", "next-stop-running"],
    ["busy:behind-mode-then-hooks", "too-late"],
    ["busy:hooks-deciding", "next-stop-when-admitted"],
    ["busy:behind-message", "too-late"],
    ["busy:blocked", "too-late"],
    ["busy:not-waiting", "too-late"],
  ]),
);

function sendNowDecisionOf(phase: SendNowPhase, position: SendNowPosition): SendNowDecision {
  return DECISIONS(`${phase}:${position}`);
}

export type { SendNowDecision, SendNowPhase, SendNowPosition };
export { sendNowDecisionOf };
