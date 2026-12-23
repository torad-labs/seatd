import type { JsonRecord } from "./acp.types.ts";
import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { promptVerdictOf } from "./acp-hook-admission.policy.ts";
import { userPromptPayload } from "./acp-hook-payload.policy.ts";
import { hooksOf, runCommands } from "./acp-hook-runs.service.ts";
import { commandsFor } from "./acp-hook-settings.policy.ts";
import { hookEnvOf, payloadBaseOf, runSessionStart } from "./acp-hooks.service.ts";
import type { PromptAdmission, PromptVerdict } from "./acp-hooks.types.ts";
import { isInboxEntry } from "./acp-inbox-cancel.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import { messageTextOf } from "./acp-transcript.policy.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import { isTurnInProgress } from "./acp-turn-progress.service.ts";
import { presentUserEntry } from "./acp-turn-prompt.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";
import { isTypedTurn, queuedOriginOf } from "./acp-typed-turn.policy.ts";

/*
 * Only typed messages run UserPromptSubmit, after SessionStart and in the order their modes allow.
 * A message neither interrupts a running turn nor is sent until its hooks finish.
 * One they block (Splice's `/login` hook among them) never reaches `agy`: when its turn comes, Desktop is
 * shown it and then the reason, as a turn of its own, so a block never mixes into a running turn's answer. What an
 * allowed prompt's hooks add (`additionalContext`) goes to `agy` with it.
 */

const ALLOWED: PromptVerdict = { kind: "allow", context: undefined };

async function waitForMode(pending: Promise<void>): Promise<PromptVerdict | undefined> {
  try {
    await pending;
    return undefined;
  } catch (error: unknown) {
    const reason = describeError(error);
    return { kind: "block", reason, error: reason };
  }
}

/**
 * Run Send Now's hooks before stopping a turn that must end for its queued mode to start. The turn is the runner's
 * work under way: while it runs, and while `agy` is opened again to be given its prompt (`isTurnInProgress`).
 */
function queuedStopMode(
  state: AcpSessionState,
  line: JsonRecord,
): { mode: string; barrier: QueuedAction; canInterrupt(): boolean } | undefined {
  const work = state.dispatching;
  if (work === undefined || !isTurnInProgress(state) || line.priority !== "now") {
    return undefined;
  }
  if (queuedOriginOf(line)?.kind === "peer") {
    return undefined;
  }
  const barrier = state.queuedActions.findLast(
    (action) => action.kind === "control" && action.beginMode !== undefined,
  );
  if (barrier?.kind === "control") {
    const mode = stringField(barrier.request, "mode");
    if (mode !== undefined && mode.length > 0) {
      // The runner's dispatch belongs to one turn across steers and across a reopen of `agy`: interrupting or ending
      // that turn retires it, and a later turn's is another.
      return { mode, barrier, canInterrupt: () => state.dispatching === work };
    }
  }
  return undefined;
}

function isStillQueued(state: AcpSessionState, line: JsonRecord): boolean {
  return state.queuedActions.some((action) => action.kind === "user" && action.line === line);
}

/** Runs `line`'s UserPromptSubmit `commands`, under `mode` when one sent now runs them ahead of its mode change. */
async function runPromptHooks(
  state: AcpSessionState,
  options: {
    readonly found: ReturnType<typeof hooksOf>;
    readonly commands: ReturnType<typeof commandsFor>;
    readonly line: JsonRecord;
    readonly mode: string | undefined;
  },
): Promise<PromptVerdict> {
  const { found, commands, line, mode } = options;
  if (found === undefined || commands.length === 0) {
    return ALLOWED;
  }
  await runSessionStart(state);
  const prompt = messageTextOf(recordField(line, "message")) ?? "";
  const base = payloadBaseOf(state, found.hooks);
  const stdin = userPromptPayload({ ...base, permissionMode: mode ?? base.permissionMode }, prompt);
  const env = hookEnvOf(state);
  return promptVerdictOf(await runCommands(state, { commands, stdin, env, isContextEvent: true }));
}

/** Every input waits for its mode, but only typed messages run UserPromptSubmit. */
function admitTypedLine(
  state: AcpSessionState,
  line: JsonRecord,
  onSettled: (verdict: PromptVerdict) => void,
): void {
  const found = hooksOf(state);
  let commands: ReturnType<typeof commandsFor> = [];
  if (found !== undefined && isTypedTurn({ origin: queuedOriginOf(line) })) {
    commands = commandsFor(found.hooks.table, { event: "UserPromptSubmit" });
  }
  const { pendingMode, hookState: session } = state;
  if (commands.length === 0 && pendingMode === undefined) {
    return;
  }
  const stopMode = queuedStopMode(state, line);
  const submit = (): Promise<PromptVerdict> =>
    runPromptHooks(state, { found, commands, line, mode: stopMode?.mode });
  // Only ready prompts join the hook chain. Send Now can stop the turn that keeps the mode queued.
  const progress = { isAwaitingMode: pendingMode !== undefined && stopMode === undefined };
  const settled = (async (): Promise<PromptVerdict> => {
    if (pendingMode !== undefined && stopMode === undefined) {
      const failure = await waitForMode(pendingMode);
      progress.isAwaitingMode = false;
      if (failure !== undefined) {
        return failure;
      }
    }
    const checked = session.submitting.then(submit).catch((error: unknown): PromptVerdict => {
      state.deps.log(`seatd-pipe: UserPromptSubmit hook failed; allowing prompt: ${describeError(error)}`);
      return ALLOWED;
    });
    session.submitting = checked.then(() => undefined);
    const verdict = await checked;
    if (stopMode === undefined || pendingMode === undefined || verdict.kind === "block") {
      return verdict;
    }
    const waiting = isTurnInProgress(state) && state.queuedActions.includes(stopMode.barrier);
    if (waiting && stopMode.canInterrupt() && isStillQueued(state, line)) {
      interruptAcpTurn(state);
    }
    return (await waitForMode(pendingMode)) ?? verdict;
  })();
  const admission: PromptAdmission = {
    verdict: undefined,
    settled,
    hasPromptHooks: commands.length > 0,
    progress,
  };
  session.admissions.set(line, admission);
  const notified = settled.then((verdict: PromptVerdict): void => {
    admission.verdict = verdict;
    // Mode acceptance can arrive during an earlier queued message. Do not interrupt that turn too.
    if (stopMode !== undefined && verdict.kind === "allow" && !stopMode.canInterrupt()) {
      state.kickActions();
      return;
    }
    try {
      onSettled(verdict);
    } catch (error: unknown) {
      state.deps.log(`seatd-pipe: UserPromptSubmit settle handler failed: ${describeError(error)}`);
    }
  });
  session.admitting = session.admitting.then(() => notified);
}

/** What the queued prompt's hooks decided, once they finished; a prompt no hook reads is allowed. */
async function admittedVerdictOf(state: AcpSessionState, entry: QueuedUserAction): Promise<PromptVerdict> {
  return (await state.hookState.admissions.get(entry.line)?.settled) ?? ALLOWED;
}

/** Shows Desktop the blocked prompt and then its hooks' reason, as a turn of its own that `agy` never sees. */
async function answerBlockedPrompt(
  state: AcpSessionState,
  live: LiveSession,
  blocked: { readonly entry: QueuedUserAction; readonly reason: string; readonly error?: string },
): Promise<void> {
  if (isInboxEntry(blocked.entry)) {
    live.drawer.recordQueueOperation({
      operation: "remove",
      commandUuid: blocked.entry.uuid,
      content: undefined,
      reason: "dropped_by_hook",
    });
  } else {
    await presentUserEntry(state, live, blocked.entry);
  }
  // `agy` was never given it: the turn drawn here is the hook's answer, and nobody's reply.
  const window = state.contextWindowOverride ?? live.roster.contextWindow;
  state.interaction.settleInput(blocked.entry.uuid, {
    status: "dropped",
    reason: "blocked by hook",
    hookReply: {
      text: blocked.reason,
      model: state.currentModel,
      window,
      ...(blocked.error !== undefined && { error: blocked.error }),
    },
  });
  // The blocked message's turn is drawn whole, at once: it runs only between these two lines.
  moveTurn(state, "began");
  tellSessionState(state, live);
  live.drawer.beginTurn({ model: state.currentModel, isSilent: false });
  live.drawer.onUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: blocked.reason },
  });
  live.drawer.endTurn({
    userMessageUuid: blocked.entry.uuid,
    stopReason: "end_turn",
    error: blocked.error,
    durationMs: 0,
    usage: EMPTY_USAGE,
    model: state.currentModel,
    window,
  });
  moveTurn(state, "ended");
  tellSessionState(state, live);
  await state.wakeup?.afterUserTurn();
}

export { admitTypedLine, admittedVerdictOf, answerBlockedPrompt };
