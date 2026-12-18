import type { JsonRecord } from "../acp/acp.types.ts";
import { errorResultFrame, userReplayFrame } from "../acp/acp-frames.policy.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import type { CodexState, LiveCodex, QueuedCodexAction, StoppedUnrecorded } from "./codex.types.ts";
import { tellCodexCommandLifecycle } from "./codex-command-lifecycle.service.ts";
import { ensureLiveCodex } from "./codex-open.service.ts";
import { stoppedMarkMessage } from "./codex-owed.policy.ts";
import { ensureHandoffForTurn, executeUserTurn } from "./codex-turn.service.ts";

/*
 * Giving the person's message to Codex, from when the queue takes it until its turn is done: Codex started for it if
 * it has none, the conversation handed to Codex if it is owed, then the message's own turn. A Stop while the message
 * is prepared ends it at once (`codex-stop.policy.ts`); it is then recorded as stopped, for Codex's next turn to
 * carry, and given no turn of its own, and nothing more is said to Desktop about it.
 */

/** Whether the person stopped the message being given to Codex while it was prepared; it was answered then. */
function isStoppedBeforeTurn(state: CodexState): boolean {
  return state.inFlight?.stage === "stopped";
}

/** The message `uuid` failed with `reason`; one the person already stopped has had its answer, so it is only logged. */
function emitTurnError(state: CodexState, uuid: string, reason: string): void {
  if (isStoppedBeforeTurn(state) && state.inFlight?.uuid === uuid) {
    state.deps.log(`seatd-pipe --codex: stopped message ${uuid} also failed: ${reason}`);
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
  const live = await ensureLiveCodex(state, {
    external: [],
    sdkNames: [],
    allNames: [],
    manifests: new Map(),
  });
  if (live === undefined) {
    emitTurnError(state, uuid, state.unusableReason ?? "codex is unavailable");
  }
  return live;
}

/**
 * Records a message the person stopped before Codex was given it, as Claude Code records one: the message, then its
 * stopped mark. Recorded so, it is the next turn's to carry (`codex-owed.policy.ts`), in this process or one that
 * resumes the conversation; with no Codex to record it through, it waits to be recorded until one opens.
 */
function recordStoppedLines(
  state: CodexState,
  live: LiveCodex,
  stopped: StoppedUnrecorded & { readonly isRecorded: boolean },
): void {
  if (!stopped.isRecorded) {
    live.drawer.recordUser(stopped.uuid, stopped.message, { origin: stopped.origin });
  }
  live.drawer.recordUser(state.deps.uuid(), stoppedMarkMessage());
  state.stoppedAhead.push(stopped.message);
}

async function recordStopped(
  state: CodexState,
  live: LiveCodex | undefined,
  stopped: StoppedUnrecorded & { readonly isRecorded: boolean },
): Promise<void> {
  if (live === undefined) {
    state.stoppedUnrecorded.push(stopped);
    return;
  }
  recordStoppedLines(state, live, stopped);
  // Written before anything else reads the transcript, such as the next Codex opening.
  await live.drawer.flushTranscript();
}

/** Messages stopped while no Codex could start are recorded through the one that now has. */
async function recordUnrecordedStops(state: CodexState, live: LiveCodex): Promise<void> {
  for (const stopped of state.stoppedUnrecorded.splice(0)) {
    recordStoppedLines(state, live, { ...stopped, isRecorded: false });
  }
  await live.drawer.flushTranscript();
}

function stoppedOf(
  entry: Extract<QueuedCodexAction, { readonly kind: "user" }>,
  isRecorded: boolean,
): StoppedUnrecorded & { readonly isRecorded: boolean } {
  return {
    uuid: entry.uuid,
    message: messageOf(entry),
    origin: recordField(entry.line, "origin"),
    isRecorded,
  };
}

function messageOf(entry: Extract<QueuedCodexAction, { readonly kind: "user" }>): JsonRecord {
  return recordField(entry.line, "message") ?? { role: "user", content: "" };
}

/**
 * Gives `entry` to Codex: starts Codex if it has none, hands it the conversation if it is owed one, then runs the
 * message's own turn. A Stop while that is prepared ends the message at once (`codex-stop.policy.ts`), so after each
 * step the message's own turn starts only if the person has not stopped it.
 */
async function giveCodexUserTurn(
  state: CodexState,
  entry: Extract<QueuedCodexAction, { readonly kind: "user" }>,
): Promise<void> {
  const initial = await liveForTurn(state, entry.uuid);
  if (initial !== undefined) {
    await recordUnrecordedStops(state, initial);
  }
  if (entry.isQueued) {
    initial?.drawer.recordQueueOperation({
      operation: "dequeue",
      commandUuid: entry.uuid,
      content: undefined,
      reason: undefined,
    });
  }
  if (isStoppedBeforeTurn(state)) {
    await recordStopped(state, initial, stoppedOf(entry, false));
    return;
  }
  if (initial === undefined) {
    return;
  }
  const live = await ensureHandoffForTurn(state, initial, {
    // A stopped message needs no Codex of its own: a handoff left undelivered stays owed to the next message.
    reopen: () => {
      if (isStoppedBeforeTurn(state)) {
        return Promise.resolve(undefined);
      }
      return liveForTurn(state, entry.uuid);
    },
    emitError: (reason: string) => emitTurnError(state, entry.uuid, reason),
  });
  if (isStoppedBeforeTurn(state)) {
    await recordStopped(state, live ?? initial, stoppedOf(entry, false));
    return;
  }
  if (live === undefined || state.deps.shutdown?.aborted === true) {
    return;
  }
  const message = messageOf(entry);
  state.deps.writeLine(userReplayFrame(live.sessionId, entry.line, { uuid: entry.uuid }));
  tellCodexCommandLifecycle(state, { line: entry.line, uuid: entry.uuid, lifecycle: "started" });
  live.drawer.recordUser(entry.uuid, message, { origin: recordField(entry.line, "origin") });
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
  state.inFlight = { uuid: entry.uuid, stage: "preparing", sentNowAhead: new Set() };
  await giveCodexUserTurn(state, entry);
  state.inFlight = undefined;
}

export { emitTurnError, runCodexUserTurn };
