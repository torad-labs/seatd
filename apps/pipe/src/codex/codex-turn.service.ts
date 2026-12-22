import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
import { releaseCommands } from "./codex-background.service.ts";
import { detachDeadCodexSession, dropApprovals } from "./codex-events.service.ts";
import { sendOwedStop } from "./codex-interrupt.service.ts";
import { STOPPED_MARK } from "./codex-owed.policy.ts";
import {
  approvalPolicyOf,
  type CodexSandboxMode,
  sandboxModeOf,
  sandboxPolicyOf,
} from "./codex-permission.policy.ts";
import { upstreamCodexModelOf } from "./codex-protocol.policy.ts";
import type { TurnOutcome } from "./codex-running-turn.policy.ts";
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

/**
 * The `sandboxPolicy` that moves the thread to the sandbox of the permission mode set since its last turn, or
 * undefined when it is already there. The workspace sandbox is sent with the user's own settings, asked of Codex
 * (`config/read`, every config layer applied); a Codex that does not answer leaves the strict one.
 */
async function sandboxMoveOf(
  state: CodexState,
  live: LiveCodex,
  sandbox: CodexSandboxMode,
): Promise<JsonRecord | undefined> {
  if (sandbox === live.sandbox) {
    return undefined;
  }
  if (sandbox !== "workspace-write") {
    return sandboxPolicyOf(sandbox);
  }
  const read = await live.connection.request("config/read", { cwd: state.deps.cwd });
  let workspace: JsonRecord | undefined;
  if (read.kind === "result") {
    workspace = recordField(recordField(read.result, "config"), "sandbox_workspace_write");
  }
  return sandboxPolicyOf(sandbox, workspace);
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
    // A permission mode set since the thread's last turn moves the thread to that mode's sandbox, from this turn on.
    const sandbox = sandboxModeOf(state.permissionMode);
    const sandboxPolicy = await sandboxMoveOf(state, live, sandbox);
    const started = await live.connection.request("turn/start", {
      threadId: live.threadId,
      input: options.input,
      model: upstreamCodexModelOf(options.turnModel, live.roster, state.deps.prefix),
      ...(state.effort !== undefined && { effort: state.effort }),
      approvalPolicy: approvalPolicyOf(state.permissionMode),
      ...(sandboxPolicy !== undefined && { sandboxPolicy }),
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
    // Once accepted, even an interrupted turn is in this thread. A refused start received nothing.
    state.pendingHandoff = undefined;
    state.stoppedAhead = [];
    live.sandbox = sandbox;
    if (state.activeTurnDone === done) {
      nameStartedTurn(state, stringField(recordField(started.result, "turn"), "id"));
      if (state.activeTurnDone === undefined) {
        // It had ended before it was named, so what it left running is let go here and not where its end was read.
        releaseCommands(live);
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
    dropApprovals(state);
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
    if (state.pendingHandoff !== undefined || state.stoppedAhead.length > 0) {
      return;
    }
    await state.deps.sessionMap
      ?.write(live.sessionId, {
        agySessionId: live.threadId,
        lastSyncedUuid: live.drawer.parentUuid,
      })
      .catch((error: unknown) => {
        state.deps.log(`seatd-pipe --codex: session map write failed: ${describeError(error)}`);
      });
  } finally {
    dropApprovals(state);
    await live.sessionRecord.write({ isBusy: false, sessionId: live.sessionId }).catch((error: unknown) => {
      state.deps.log(`seatd-pipe --codex: session record idle write failed: ${describeError(error)}`);
    });
  }
}

export { executeUserTurn };
