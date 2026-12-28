import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
import { withdrawTurnAsks } from "./codex-asks.service.ts";
import { releaseCommands } from "./codex-background.service.ts";
import { detachDeadCodexSession } from "./codex-events.service.ts";
import { sendOwedStop } from "./codex-interrupt.service.ts";
import { STOPPED_MARK } from "./codex-owed.policy.ts";
import {
  approvalPolicyOf,
  type CodexPlace,
  isSandboxMoved,
  sandboxModeOf,
  sandboxPolicyOf,
} from "./codex-permission.policy.ts";
import { upstreamCodexModelOf } from "./codex-protocol.policy.ts";
import type { TurnOutcome } from "./codex-running-turn.policy.ts";
import { endTurnSteps } from "./codex-stop-step.service.ts";
import { beginTurn, nameStartedTurn } from "./codex-turn-completion.service.ts";
import { turnEndOf } from "./codex-turn-outcomes.policy.ts";
import { contextTokensOf } from "./codex-usage.policy.ts";

// Conversation history is context for the person's turn, never a separate tool-capable request.
function userInputBlocksOf(content: JsonValue | undefined): JsonRecord[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (!Array.isArray(content)) {
    return [{ type: "text", text: "" }];
  }
  const parts: JsonRecord[] = [];
  for (const entry of content.filter(isJsonRecord)) {
    if (stringField(entry, "type") === "text") {
      parts.push({ type: "text", text: stringField(entry, "text") ?? "" });
    }
  }
  if (parts.length === 0) {
    return [{ type: "text", text: "" }];
  }
  return parts;
}

/** Where the session's next turn works: by the permission mode, working folder and added folders it holds now. */
function placeOf(state: CodexState): CodexPlace {
  return {
    sandbox: sandboxModeOf(state.permissionMode),
    cwd: state.cwd,
    folders: [...new Set([...state.addedFolders, ...state.permissionFolders])],
  };
}

/**
 * What `turn/start` carries to move the thread to `place`, from this turn on: nothing of what it already has. The
 * workspace sandbox is sent with the user's own settings, asked of Codex (`config/read`, every config layer applied);
 * a Codex that does not answer leaves the strict one.
 */
async function moveOf(live: LiveCodex, place: CodexPlace): Promise<JsonRecord> {
  const move: Record<string, JsonValue> = {};
  if (place.cwd !== live.place.cwd) {
    move.cwd = place.cwd;
  }
  if (!isSandboxMoved(live.place, place)) {
    return move;
  }
  let workspace: JsonRecord | undefined;
  if (place.sandbox === "workspace-write") {
    const read = await live.connection.request("config/read", { cwd: place.cwd });
    if (read.kind === "result") {
      workspace = recordField(recordField(read.result, "config"), "sandbox_workspace_write");
    }
  }
  move.sandboxPolicy = sandboxPolicyOf(place, workspace);
  return move;
}

/**
 * The input of a turn: the messages the person stopped before Codex was given them, each followed by Claude Code's
 * mark of a stopped message, as the transcript records them (`codex-owed.policy.ts`), then the message itself.
 */
function turnInputOf(state: CodexState, message: JsonRecord): JsonRecord[] {
  const stopped = state.stoppedAhead.flatMap((owed: JsonRecord): JsonRecord[] => [
    ...userInputBlocksOf(owed.content),
    { type: "text", text: STOPPED_MARK },
  ]);
  const history = state.pendingHandoff;
  const input = [...stopped, ...userInputBlocksOf(message.content)];
  if (history !== undefined) {
    input.unshift({ type: "text", text: history });
  }
  return input;
}

/**
 * Saves that the thread holds the transcript through its last row, once the rows queued so far are written
 * (`TurnDrawer.savePlace`): a place read in the tick a turn ends stops one reply short, and the next open hands
 * Codex that reply as another model's turn. Asked and never waited for, so Codex is closed, and the turn over, before
 * the transcript is written. A restart waits for the transcript before it opens the next Codex, and so for this; the
 * Codex opened after one was lost does not (`ensureLiveCodex`), and a place of the lost one that lands once it is live
 * is dropped. Not while the thread is owed a handoff or stopped messages, when its place stays where the open left it
 * (`codex-owed.policy.ts`).
 */
function saveThreadPlace(state: CodexState, live: LiveCodex): void {
  if (state.pendingHandoff !== undefined || state.stoppedAhead.length > 0) {
    return;
  }
  live.drawer.savePlace((place: string | null): Promise<void> | undefined => {
    // A Codex opened since this one was let go says the thread's place now, and may be on another thread.
    if (state.live !== undefined && state.live !== live) {
      return undefined;
    }
    return state.deps.sessionMap
      ?.write(live.sessionId, { agySessionId: live.threadId, lastSyncedUuid: place })
      .catch((error: unknown): void => {
        state.deps.log(`seatd-pipe --codex: session map write failed: ${describeError(error)}`);
      });
  });
}

/**
 * Codex accepted the turn: even interrupted, it is in this thread, with the handoff and the stopped messages its input
 * carried, where a refused start received nothing. The thread's place is saved now, so a Codex killed in the turn is
 * not handed its message again by the next open.
 */
function noteTurnAccepted(state: CodexState, live: LiveCodex, place: CodexPlace): void {
  state.pendingHandoff = undefined;
  state.stoppedAhead = [];
  live.place = place;
  saveThreadPlace(state, live);
}

function endOwnTurn(ownTurn: CodexState["inFlight"]): void {
  if (ownTurn !== undefined) {
    ownTurn.stage = "after-turn";
  }
}

async function runTurnOnCodex(
  state: CodexState,
  live: LiveCodex,
  options: { readonly input: JsonRecord[]; readonly turnModel: string },
): Promise<TurnOutcome> {
  if (state.deps.shutdown?.aborted === true) {
    return { status: "interrupted", error: undefined };
  }
  const done = beginTurn(state);
  state.isTurnRunning = true;
  const ownTurn = state.inFlight;
  if (ownTurn !== undefined) {
    ownTurn.stage = "turn";
  }
  try {
    live.drawer.beginTurn({ model: options.turnModel, isSilent: false });
    const place = placeOf(state);
    const move = await moveOf(live, place);
    const started = await live.connection.request("turn/start", {
      threadId: live.threadId,
      input: options.input,
      model: upstreamCodexModelOf(options.turnModel, live.roster, state.deps.prefix),
      ...(state.effort !== undefined && { effort: state.effort }),
      approvalPolicy: approvalPolicyOf(state.permissionMode),
      ...move,
    });
    if (started.kind !== "result") {
      if (started.kind === "ended") {
        detachDeadCodexSession(state, live.connection);
      }
      let error = "codex turn failed";
      if (started.kind === "refused") {
        error = started.message;
      }
      return { status: "failed", error };
    }
    noteTurnAccepted(state, live, place);
    if (state.activeTurnDone === done) {
      nameStartedTurn(state, stringField(recordField(started.result, "turn"), "id"));
      if (state.activeTurnDone === undefined) {
        // It had ended before it was named, so what it left running is let go here and not where its end was read.
        releaseCommands(state, live);
      }
      // A stop owed to the turn goes now if Codex already said it started; else on its `turn/started`.
      sendOwedStop(state, live);
    }
    return await done.ended;
  } finally {
    if (state.activeTurnDone === done) {
      state.activeTurnDone = undefined;
      state.activeTurnId = undefined;
      state.activeTurnStarted = undefined;
      state.isInterruptAsked = false;
    }
    state.isTurnRunning = false;
    endOwnTurn(ownTurn);
  }
}

async function executeUserTurn(state: CodexState, live: LiveCodex, message: JsonRecord): Promise<void> {
  await live.sessionRecord.write({ isBusy: true, sessionId: live.sessionId });
  try {
    // Stopped while it waited to start: its own turn never starts (`codex-user-turn.service.ts` records it).
    if (state.inFlight?.stage === "stopped") {
      return;
    }
    const startedAt = state.deps.now();
    const turnModel = state.currentModel;
    const outcome = await runTurnOnCodex(state, live, {
      input: turnInputOf(state, message),
      turnModel,
    });
    withdrawTurnAsks(state);
    const durationMs = Math.max(0, state.deps.now() - startedAt);
    const end = turnEndOf(outcome);
    live.drawer.endTurn({
      stopReason: end.stopReason,
      error: end.error,
      durationMs,
      usage: state.lastUsage,
      contextTokens: contextTokensOf(state.lastUsage),
      model: turnModel,
      window: state.contextWindow,
    });
    endTurnSteps(state, live, { agent: undefined, isStopped: end.stopReason === "cancelled" });
    saveThreadPlace(state, live);
  } finally {
    withdrawTurnAsks(state);
    await live.sessionRecord.write({ isBusy: false, sessionId: live.sessionId }).catch((error: unknown) => {
      state.deps.log(`seatd-pipe --codex: session record idle write failed: ${describeError(error)}`);
    });
  }
}

export { executeUserTurn };
