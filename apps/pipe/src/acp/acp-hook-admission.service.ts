import type { JsonRecord } from "./acp.types.ts";
import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { promptVerdictOf } from "./acp-hook-admission.policy.ts";
import { userPromptPayload } from "./acp-hook-payload.policy.ts";
import { hooksOf, runCommands } from "./acp-hook-runs.service.ts";
import { commandsFor } from "./acp-hook-settings.policy.ts";
import { hookEnvOf, payloadBaseOf, runSessionStart } from "./acp-hooks.service.ts";
import type { PromptAdmission, PromptVerdict } from "./acp-hooks.types.ts";
import { isInboxEntry } from "./acp-inbox-cancel.service.ts";
import { recordField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { messageTextOf } from "./acp-transcript.policy.ts";
import { presentUserEntry } from "./acp-turn-prompt.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";
import { isTypedTurn, queuedOriginOf } from "./acp-typed-turn.policy.ts";

/*
 * UserPromptSubmit for an `agy` session: a prompt the user typed (never a peer message, which enters the queue
 * elsewhere) is read by its hooks the moment it arrives, after SessionStart's and in the order Desktop sent prompts,
 * while it waits in the queue as Desktop sees it. It neither interrupts a running turn nor is sent until its hooks
 * finish. One they block (Splice's `/login` hook among them) never reaches `agy`: when its turn comes, Desktop is
 * shown it and then the reason, as a turn of its own, so a block never mixes into a running turn's answer. What an
 * allowed prompt's hooks add (`additionalContext`) goes to `agy` with it.
 */

const ALLOWED: PromptVerdict = { kind: "allow", context: undefined };

/** Starts UserPromptSubmit for a typed stdin `line`; `onSettled` runs once its hooks finish. */
function admitTypedLine(
  state: AcpSessionState,
  line: JsonRecord,
  onSettled: (verdict: PromptVerdict) => void,
): void {
  const found = hooksOf(state);
  if (found === undefined || !isTypedTurn({ origin: queuedOriginOf(line) })) {
    return;
  }
  const commands = commandsFor(found.hooks.table, { event: "UserPromptSubmit" });
  if (commands.length === 0) {
    return;
  }
  const { session } = found;
  const settled = session.admitting
    .then(async (): Promise<PromptVerdict> => {
      await runSessionStart(state);
      const prompt = messageTextOf(recordField(line, "message")) ?? "";
      const stdin = userPromptPayload(payloadBaseOf(state, found.hooks), prompt);
      const env = hookEnvOf(state);
      return promptVerdictOf(await runCommands(state, { commands, stdin, env, isContextEvent: true }));
    })
    .catch((error: unknown): PromptVerdict => {
      state.deps.log(`seatd-pipe: UserPromptSubmit hook failed; allowing prompt: ${describeError(error)}`);
      return ALLOWED;
    });
  const admission: PromptAdmission = { verdict: undefined, settled };
  session.admissions.set(line, admission);
  session.admitting = settled.then((verdict: PromptVerdict): void => {
    admission.verdict = verdict;
    try {
      onSettled(verdict);
    } catch (error: unknown) {
      state.deps.log(`seatd-pipe: UserPromptSubmit settle handler failed: ${describeError(error)}`);
    }
  });
}

/** What the queued prompt's hooks decided, once they finished; a prompt no hook reads is allowed. */
async function admittedVerdictOf(state: AcpSessionState, entry: QueuedUserAction): Promise<PromptVerdict> {
  return (await state.hookState.admissions.get(entry.line)?.settled) ?? ALLOWED;
}

/** Shows Desktop the blocked prompt and then its hooks' reason, as a turn of its own that `agy` never sees. */
async function answerBlockedPrompt(
  state: AcpSessionState,
  live: LiveSession,
  blocked: { readonly entry: QueuedUserAction; readonly reason: string },
): Promise<void> {
  const context = { sessionId: live.sessionId, uuid: (): string => state.deps.uuid() };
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
  state.deps.writeLine(sessionStateChangedFrame(context, "running"));
  live.drawer.beginTurn({ model: state.currentModel, isSilent: false });
  live.drawer.onUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: blocked.reason },
  });
  live.drawer.endTurn({
    userMessageUuid: blocked.entry.uuid,
    stopReason: "end_turn",
    error: undefined,
    durationMs: 0,
    usage: EMPTY_USAGE,
    model: state.currentModel,
    window: state.contextWindowOverride ?? live.roster.contextWindow,
  });
  state.deps.writeLine(sessionStateChangedFrame(context, "idle"));
  await state.wakeup?.afterUserTurn();
}

export { admitTypedLine, admittedVerdictOf, answerBlockedPrompt };
