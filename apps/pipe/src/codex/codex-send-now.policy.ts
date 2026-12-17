import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";

/*
 * What Send now (`update_queued_message`, or a message sent at priority "now") does on a Codex session, decided by the
 * phase the session is in and where the named message stands. Every pair has one row (`namingEvery`), so a phase or a
 * position added later does not compile until each of its pairs is decided.
 *
 * Phases:
 * - `not-initialized`: `initialize` is not answered, and no message is being given to Codex;
 * - `codex-starting`: a message has been taken off the queue and Codex is being started, or restarted, for it;
 * - `handoff-running`: the silent handoff turn (after a model switch, or on resuming a conversation) runs ahead of the
 *   message taken off the queue;
 * - `before-turn`: that message's Codex is open and its own turn has not started (between the handoff and the turn);
 * - `user-turn-running`: a message's own turn runs on Codex;
 * - `after-turn`: that turn has ended and is being recorded, so the next message is about to be given to Codex;
 * - `idle-with-queue`: no message is being given to Codex, and requests or messages wait (a request may be served);
 * - `idle-empty`: no message is being given to Codex, and nothing waits.
 * Positions of the named message:
 * - `running`: it is the message being given to Codex, in any phase of that;
 * - `next`: it is the first thing waiting;
 * - `behind-messages`: only messages wait ahead of it;
 * - `behind-requests`: requests wait ahead of it (`initialize`, a rename, a change waiting for `initialize`), and every
 *   message ahead of it waits behind the last of them: it never goes ahead of a request the person made before writing
 *   it, and moved up to that request it is the next message Codex is given;
 * - `behind-request-and-message`: a message waits ahead of a request that waits ahead of it, so even moved up to that
 *   request it would still come after that message;
 * - `unknown`: this session does not hold it: Codex has had it, Desktop withdrew it, or it was never sent here.
 * Decisions, and Desktop's answer to each:
 * - `next`: it becomes the next message Codex is given, and nothing runs to be stopped: `applied`;
 * - `next-stop-running`: it becomes next, and the running turn is stopped for it (`turn/interrupt`), at once once Codex
 *   has said `turn/started` for the turn, else as soon as it does (`codex-interrupt.service.ts`): `applied`;
 * - `next-stop-when-started`: it becomes next, and the message being given to Codex is stopped as soon as Codex starts
 *   its own turn, never its silent handoff, so that message ends cancelled and stays in Codex's thread: `applied`.
 *   Until the stop is sent it stays owed by the message sent now, and withdrawing that message takes it back
 *   (`codex-stop.policy.ts`);
 * - `too-late`: nothing changes, the message keeps its place and nothing is stopped: `too_late`. A message that cannot
 *   be the next one Codex is given is not moved part of the way either, so what Desktop is told is what happened.
 * Desktop takes `applied` as done and `too_late` as final; any other answer makes it withdraw and send the message
 * again on its own (Claude Desktop's `sendSteeredNow`: `c!=="too_late"&&r(!0)`), so these are the only two given.
 * Pairs no sequence can reach (a message `running` while nothing is given to Codex; a message waiting while nothing
 * waits) are decided `too-late`, the answer that changes nothing.
 */

const PHASES = [
  "not-initialized",
  "codex-starting",
  "handoff-running",
  "before-turn",
  "user-turn-running",
  "after-turn",
  "idle-with-queue",
  "idle-empty",
] as const;
const POSITIONS = [
  "running",
  "next",
  "behind-messages",
  "behind-requests",
  "behind-request-and-message",
  "unknown",
] as const;

type SendNowPhase = (typeof PHASES)[number];
type SendNowPosition = (typeof POSITIONS)[number];
type SendNowDecision = "next" | "next-stop-running" | "next-stop-when-started" | "too-late";
type Pair = `${SendNowPhase}:${SendNowPosition}`;

const DECISIONS = readerOf<Pair, SendNowDecision>(
  namingEvery<Pair, SendNowDecision>()([
    ["not-initialized:running", "too-late"],
    ["not-initialized:next", "next"],
    ["not-initialized:behind-messages", "next"],
    ["not-initialized:behind-requests", "next"],
    ["not-initialized:behind-request-and-message", "too-late"],
    ["not-initialized:unknown", "too-late"],

    ["codex-starting:running", "too-late"],
    ["codex-starting:next", "next-stop-when-started"],
    ["codex-starting:behind-messages", "next-stop-when-started"],
    ["codex-starting:behind-requests", "next-stop-when-started"],
    ["codex-starting:behind-request-and-message", "too-late"],
    ["codex-starting:unknown", "too-late"],

    ["handoff-running:running", "too-late"],
    ["handoff-running:next", "next-stop-when-started"],
    ["handoff-running:behind-messages", "next-stop-when-started"],
    ["handoff-running:behind-requests", "next-stop-when-started"],
    ["handoff-running:behind-request-and-message", "too-late"],
    ["handoff-running:unknown", "too-late"],

    ["before-turn:running", "too-late"],
    ["before-turn:next", "next-stop-when-started"],
    ["before-turn:behind-messages", "next-stop-when-started"],
    ["before-turn:behind-requests", "next-stop-when-started"],
    ["before-turn:behind-request-and-message", "too-late"],
    ["before-turn:unknown", "too-late"],

    ["user-turn-running:running", "too-late"],
    ["user-turn-running:next", "next-stop-running"],
    ["user-turn-running:behind-messages", "next-stop-running"],
    ["user-turn-running:behind-requests", "next-stop-running"],
    ["user-turn-running:behind-request-and-message", "too-late"],
    ["user-turn-running:unknown", "too-late"],

    ["after-turn:running", "too-late"],
    ["after-turn:next", "next"],
    ["after-turn:behind-messages", "next"],
    ["after-turn:behind-requests", "next"],
    ["after-turn:behind-request-and-message", "too-late"],
    ["after-turn:unknown", "too-late"],

    ["idle-with-queue:running", "too-late"],
    ["idle-with-queue:next", "next"],
    ["idle-with-queue:behind-messages", "next"],
    ["idle-with-queue:behind-requests", "next"],
    ["idle-with-queue:behind-request-and-message", "too-late"],
    ["idle-with-queue:unknown", "too-late"],

    ["idle-empty:running", "too-late"],
    ["idle-empty:next", "too-late"],
    ["idle-empty:behind-messages", "too-late"],
    ["idle-empty:behind-requests", "too-late"],
    ["idle-empty:behind-request-and-message", "too-late"],
    ["idle-empty:unknown", "too-late"],
  ]),
);

function sendNowDecisionOf(phase: SendNowPhase, position: SendNowPosition): SendNowDecision {
  return DECISIONS(`${phase}:${position}`);
}

export type { SendNowDecision, SendNowPhase, SendNowPosition };
export { sendNowDecisionOf };
