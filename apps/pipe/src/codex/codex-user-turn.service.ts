import { errorResultFrame, userReplayFrame } from "../acp/acp-frames.policy.ts";
import { recordedOriginOf } from "../acp/acp-transcript.policy.ts";
import type { CodexInFlight, CodexState, LiveCodex, QueuedCodexAction } from "./codex.types.ts";
import { tellCodexCommandLifecycle } from "./codex-command-lifecycle.service.ts";
import { ensureLiveCodex } from "./codex-open.service.ts";
import { answerRestartWaiters } from "./codex-restart.service.ts";
import { messageOf, recordStopped, recordUnrecordedStops, stoppedOf } from "./codex-stopped.service.ts";
import { executeUserTurn } from "./codex-turn.service.ts";

/*
 * Giving the person's message to Codex, from when the queue takes it until its turn is done: Codex started for it if
 * it has none, any owed conversation included in the message's own turn. A Stop while the message
 * is prepared ends it at once (`codex-stop.policy.ts`); it is then recorded as stopped, for Codex's next turn to
 * carry, and given no turn of its own, and nothing more is said to Desktop about it. One withdrawn before Desktop is
 * told it started, while Codex is started for it or the one before is ended, is not recorded either.
 */

/** Whether the person stopped the message being given to Codex while it was prepared; it was answered then. */
function isStoppedBeforeTurn(state: CodexState): boolean {
  return state.inFlight?.stage === "stopped";
}

/** Whether the person took back the message being given to Codex, before Desktop was told it started. */
function isWithdrawn(state: CodexState): boolean {
  return state.inFlight?.stage === "withdrawn";
}

/**
 * The message `uuid` failed with `reason`. One the person already stopped has had its answer, and one they withdrew is
 * owed none, so that is only logged.
 */
function emitTurnError(state: CodexState, uuid: string, reason: string): void {
  if (state.inFlight?.uuid === uuid && (isStoppedBeforeTurn(state) || isWithdrawn(state))) {
    state.deps.log(`seatd-pipe --codex: ${state.inFlight.stage} message ${uuid} also failed: ${reason}`);
    return;
  }
  const frame = errorResultFrame(
    // The session the seat last ran, once one opened; until then the one it was started as.
    { sessionId: state.resumeSessionId ?? state.earlySessionId, uuid: () => state.deps.uuid() },
    reason,
  );
  state.deps.writeLine({ ...frame, ...Object.fromEntries([["user_message_uuid", uuid]]) });
}

async function liveForTurn(state: CodexState, uuid: string): Promise<LiveCodex | undefined> {
  const live = await ensureLiveCodex(state);
  // The turn is not waited for: a change Codex does not have by now is held for the turn's end, as one made in it is.
  answerRestartWaiters(state);
  if (live === undefined) {
    emitTurnError(state, uuid, state.unusableReason ?? "codex is unavailable");
  }
  return live;
}

/**
 * Gives Codex the history and the message in one interruptible turn.
 */
async function giveCodexUserTurn(
  state: CodexState,
  entry: Extract<QueuedCodexAction, { readonly kind: "user" }>,
  inFlight: CodexInFlight,
): Promise<void> {
  let live = await liveForTurn(state, entry.uuid);
  if (live !== undefined) {
    await recordUnrecordedStops(state, live);
    const isGiven = !(isStoppedBeforeTurn(state) || isWithdrawn(state));
    if (state.live !== live && isGiven && !state.deps.shutdown?.aborted) {
      live = await liveForTurn(state, entry.uuid);
    }
  }
  if (isWithdrawn(state)) {
    if (entry.isQueued) {
      live?.drawer.recordQueueOperation({
        operation: "remove",
        commandUuid: entry.uuid,
        content: undefined,
        reason: "cleared_on_cancel",
      });
    }
    return;
  }
  if (entry.isQueued) {
    live?.drawer.recordQueueOperation({
      operation: "dequeue",
      commandUuid: entry.uuid,
      content: undefined,
      reason: undefined,
    });
  }
  if (isStoppedBeforeTurn(state)) {
    await recordStopped(state, live, stoppedOf(entry, false));
    return;
  }
  if (live === undefined || state.deps.shutdown?.aborted === true) {
    return;
  }
  const message = messageOf(entry);
  inFlight.stage = "told";
  state.deps.writeLine(userReplayFrame(live.sessionId, entry.line, { uuid: entry.uuid }));
  tellCodexCommandLifecycle(state, { line: entry.line, uuid: entry.uuid, lifecycle: "started" });
  live.drawer.recordUser(entry.uuid, message, { origin: recordedOriginOf(entry.line) });
  await executeUserTurn(state, live, message);
  if (isStoppedBeforeTurn(state)) {
    // Stopped after it was recorded, while its turn waited to start.
    await recordStopped(state, live, stoppedOf(entry, true));
  }
}

/**
 * Gives `entry` to Codex as the message in flight. One that throws stays in flight for the session loop's failure
 * handling, so that a message the person already stopped is not answered a second time (`emitTurnError`).
 */
async function runCodexUserTurn(
  state: CodexState,
  entry: Extract<QueuedCodexAction, { readonly kind: "user" }>,
): Promise<void> {
  const inFlight: CodexInFlight = { uuid: entry.uuid, stage: "preparing", sentNowAhead: new Set() };
  state.inFlight = inFlight;
  await giveCodexUserTurn(state, entry, inFlight);
  state.inFlight = undefined;
}

export { emitTurnError, runCodexUserTurn };
