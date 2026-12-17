import type { JsonRecord } from "../acp/acp.types.ts";
import { errorResultFrame, userReplayFrame } from "../acp/acp-frames.policy.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import type { CodexState, LiveCodex, QueuedCodexAction } from "./codex.types.ts";
import { ensureLiveCodex } from "./codex-open.service.ts";
import { ensureHandoffForTurn, executeUserTurn, oweStoppedMessage } from "./codex-turn.service.ts";

/*
 * Giving the person's message to Codex, from when the queue takes it until its turn is done: Codex started for it if
 * it has none, the conversation handed to Codex if it is owed, then the message's own turn. A Stop while the message
 * is prepared ends it at once (`codex-stop.policy.ts`); it is then kept for Codex's next turn and given no turn of its
 * own, and nothing more is said to Desktop about it.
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

/** The person stopped `entry` before its turn: it is kept in the transcript Desktop resumes and owed to Codex. */
function setAsideStopped(
  state: CodexState,
  live: LiveCodex | undefined,
  entry: Extract<QueuedCodexAction, { readonly kind: "user" }>,
): void {
  const message = messageOf(entry);
  live?.drawer.recordUser(entry.uuid, message, { origin: recordField(entry.line, "origin") });
  oweStoppedMessage(state, message);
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
  if (entry.isQueued) {
    initial?.drawer.recordQueueOperation({
      operation: "dequeue",
      commandUuid: entry.uuid,
      content: undefined,
      reason: undefined,
    });
  }
  if (isStoppedBeforeTurn(state)) {
    setAsideStopped(state, initial, entry);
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
    setAsideStopped(state, live ?? initial, entry);
    return;
  }
  if (live === undefined || state.deps.shutdown?.aborted === true) {
    return;
  }
  const message = messageOf(entry);
  state.deps.writeLine(userReplayFrame(live.sessionId, entry.line, { uuid: entry.uuid }));
  live.drawer.recordUser(entry.uuid, message, { origin: recordField(entry.line, "origin") });
  await executeUserTurn(state, live, message);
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
