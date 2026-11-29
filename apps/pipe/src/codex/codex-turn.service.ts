import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexState, LiveCodex, TurnOutcome } from "./codex.types.ts";
import { detachDeadCodexSession, dropApprovals } from "./codex-events.service.ts";
import {
  approvalPolicyOf,
  type CodexSandboxMode,
  sandboxModeOf,
  sandboxPolicyOf,
} from "./codex-permission.policy.ts";
import { upstreamCodexModelOf } from "./codex-protocol.policy.ts";
import { interruptCodexTurn } from "./codex-session-controls.service.ts";

/*
 * One turn on `codex app-server` for `seatd-pipe --codex`: `turn/start` and its `turn/completed` outcome, the silent
 * cross-model handoff turn that precedes a user turn, and the user turn's result frame and persisted state.
 */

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

async function runTurnOnCodex(
  state: CodexState,
  live: LiveCodex,
  options: { readonly input: JsonRecord[]; readonly isSilent: boolean; readonly turnModel: string },
): Promise<TurnOutcome> {
  if (state.deps.shutdown?.aborted === true) {
    return { status: "interrupted", error: undefined };
  }
  const done = Promise.withResolvers<TurnOutcome>();
  state.activeTurnDone = done;
  state.isTurnRunning = true;
  live.drawer.beginTurn({ model: options.turnModel, isSilent: options.isSilent });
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
    state.activeTurnDone = undefined;
    state.isInterruptAsked = false;
    state.isTurnRunning = false;
    if (started.kind === "ended") {
      detachDeadCodexSession(state, live.connection);
    }
    let error = "codex turn failed";
    if (started.kind === "refused") {
      error = started.message;
    }
    return { status: "failed", error };
  }
  live.sandbox = sandbox;
  if (state.activeTurnDone === done) {
    state.activeTurnId = stringField(recordField(started.result, "turn"), "id");
    if (state.isInterruptAsked) {
      interruptCodexTurn(state);
    }
  }
  const outcome = await done.promise;
  state.isTurnRunning = false;
  return outcome;
}

/**
 * Sends a pending cross-model handoff as a silent turn before the user's. Returns false when codex died during it:
 * the handoff is pending again, for the respawned thread.
 */
async function deliverPendingHandoff(state: CodexState, live: LiveCodex): Promise<boolean> {
  const handoff = state.pendingHandoff;
  if (handoff === undefined) {
    return true;
  }
  state.pendingHandoff = undefined;
  const handoffModel = state.currentModel;
  const outcome = await runTurnOnCodex(state, live, {
    input: [{ type: "text", text: handoff }],
    isSilent: true,
    turnModel: handoffModel,
  });
  live.drawer.endTurn({
    stopReason: "end_turn",
    error: undefined,
    durationMs: 0,
    usage: EMPTY_USAGE,
    model: handoffModel,
    window: state.contextWindow,
  });
  if (outcome.status === "failed" && state.live !== live) {
    state.pendingHandoff = handoff;
    return false;
  }
  return true;
}

async function executeUserTurn(state: CodexState, live: LiveCodex, message: JsonRecord): Promise<void> {
  await live.sessionRecord.write({ isBusy: true, sessionId: live.sessionId });
  const startedAt = state.deps.now();
  const turnModel = state.currentModel;
  const outcome = await runTurnOnCodex(state, live, {
    input: userInputBlocksOf(message.content),
    isSilent: false,
    turnModel,
  });
  dropApprovals(state);
  const durationMs = Math.max(0, state.deps.now() - startedAt);
  let stopReason = "end_turn";
  if (outcome.status === "interrupted") {
    stopReason = "cancelled";
  }
  live.drawer.endTurn({
    stopReason,
    error: outcome.error,
    durationMs,
    usage: state.lastUsage,
    model: turnModel,
    window: state.contextWindow,
  });
  await state.deps.sessionMap?.write(live.sessionId, {
    agySessionId: live.threadId,
    lastSyncedUuid: live.drawer.parentUuid,
  });
  await live.sessionRecord.write({ isBusy: false, sessionId: live.sessionId });
}

export { deliverPendingHandoff, executeUserTurn };
