import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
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

/*
 * One turn on `codex app-server` for `seatd-pipe --codex`: `turn/start` and its `turn/completed` outcome, the silent
 * cross-model handoff turn that precedes a user turn, and the user turn's result frame and persisted state.
 */

interface HandoffDelivery {
  readonly isDelivered: boolean;
  readonly error: string | undefined;
}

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
 * The message being given to Codex starts its own turn (a silent handoff is not its own): a stop a Send now owes it is
 * sent once Codex has started the turn (`sendOwedStop`), never to the handoff before it.
 */
function startOwnTurn(state: CodexState, isSilent: boolean): CodexState["inFlight"] {
  const { inFlight } = state;
  if (isSilent || inFlight === undefined) {
    return undefined;
  }
  inFlight.stage = "turn";
  return inFlight;
}

/**
 * The input of a turn: the messages the person stopped before Codex was given them, each followed by Claude Code's
 * mark of a stopped message, as the transcript records them (`codex-owed.policy.ts`), then the message itself.
 */
function turnInputOf(state: CodexState, message: JsonRecord): JsonRecord[] {
  const stopped = state.stoppedAhead
    .splice(0)
    .flatMap((owed: JsonRecord): JsonRecord[] => [
      ...userInputBlocksOf(owed.content),
      { type: "text", text: STOPPED_MARK },
    ]);
  return [...stopped, ...userInputBlocksOf(message.content)];
}

function endOwnTurn(ownTurn: CodexState["inFlight"]): void {
  if (ownTurn !== undefined) {
    ownTurn.stage = "after-turn";
  }
}

async function runTurnOnCodex(
  state: CodexState,
  live: LiveCodex,
  options: { readonly input: JsonRecord[]; readonly isSilent: boolean; readonly turnModel: string },
): Promise<TurnOutcome> {
  if (state.deps.shutdown?.aborted === true) {
    return { status: "interrupted", error: undefined };
  }
  const done = beginTurn(state);
  state.isTurnRunning = true;
  const ownTurn = startOwnTurn(state, options.isSilent);
  try {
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
      nameStartedTurn(state, stringField(recordField(started.result, "turn"), "id"));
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

/**
 * Sends a pending cross-model handoff as a silent turn before the user's. Restores `pendingHandoff` and returns
 * `{ isDelivered: false }` whenever the handoff does not cleanly complete (crash, refusal, interrupt, or throw).
 */
async function deliverPendingHandoff(state: CodexState, live: LiveCodex): Promise<HandoffDelivery> {
  const handoff = state.pendingHandoff;
  if (handoff === undefined) {
    return { isDelivered: true, error: undefined };
  }
  state.pendingHandoff = undefined;
  const handoffModel = state.currentModel;
  let outcome: TurnOutcome | undefined;
  try {
    outcome = await runTurnOnCodex(state, live, {
      input: [{ type: "text", text: handoff.text }],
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
  } finally {
    if (outcome === undefined || !turnEndOf(outcome).isSuccess) {
      state.pendingHandoff = handoff;
    }
  }
  const end = turnEndOf(outcome);
  if (end.isSuccess) {
    // The thread now holds the transcript through the handoff's last record, and is handed nothing before it again.
    await state.deps.sessionMap
      ?.write(live.sessionId, { agySessionId: live.threadId, lastSyncedUuid: handoff.through })
      .catch((mapError: unknown) => {
        state.deps.log(
          `seatd-pipe --codex: session map write after handoff failed: ${describeError(mapError)}`,
        );
      });
    return { isDelivered: true, error: undefined };
  }
  let error = end.error ?? "codex handoff failed";
  if (end.stopReason === "cancelled" && end.error === undefined) {
    error = "codex handoff interrupted";
  }
  return { isDelivered: false, error };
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
      isSilent: false,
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

function isShutdownAborted(state: CodexState): boolean {
  return state.deps.shutdown?.aborted === true;
}

async function ensureHandoffForTurn(
  state: CodexState,
  initial: LiveCodex,
  options: { reopen(): Promise<LiveCodex | undefined>; emitError(reason: string): void },
): Promise<LiveCodex | undefined> {
  let live = initial;
  const handoff = await deliverPendingHandoff(state, live);
  if (handoff.isDelivered && state.live === live) {
    return live;
  }
  if (isShutdownAborted(state)) {
    return undefined;
  }
  if (state.live !== live) {
    // codex died during the handoff: respawn once and hand off again, never run the user's turn on a dead thread.
    const respawned = await options.reopen();
    if (respawned === undefined) {
      return undefined;
    }
    live = respawned;
    const retry = await deliverPendingHandoff(state, live);
    if (retry.isDelivered && state.live === live) {
      return live;
    }
    if (!isShutdownAborted(state)) {
      options.emitError(retry.error ?? "codex handoff failed");
    }
    return undefined;
  }
  options.emitError(handoff.error ?? "codex handoff failed");
  return undefined;
}

export { ensureHandoffForTurn, executeUserTurn };
