import type { JsonRecord } from "./acp.types.ts";
import { couldBeWarning } from "./acp-agy-recovery.policy.ts";
import { commandsOfUpdate, usageOfSessionUpdate } from "./acp-control.policy.ts";
import { commandListOf } from "./acp-control-frames.policy.ts";
import { observeToolUpdate, observeTurnText } from "./acp-hook-tools.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import {
  isWorkNoticeUpdate,
  notedIn,
  notificationFrame,
  processNoticeOf,
  sessionNoticeOf,
} from "./acp-notifications.policy.ts";
import { noteContextSize } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { mergeSlashCommands } from "./acp-skills.policy.ts";
import { observeTurnUpdate } from "./acp-turn-steer.service.ts";

function isDrawnTurnUpdate(update: JsonRecord): boolean {
  const kind = stringField(update, "sessionUpdate");
  if (kind === "tool_call" || kind === "tool_call_update") {
    return true;
  }
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    return (stringField(recordField(update, "content"), "text")?.length ?? 0) > 0;
  }
  return false;
}

function report(state: AcpSessionState, event: JsonRecord | undefined, isWork = false): void {
  if (event !== undefined && state.live !== undefined && !state.isClosed) {
    if (isWork && state.isTurnRunning && event.subtype === "informational") {
      state.hasTurnDrawnOutput = true;
    }
    state.deps.writeLine(notificationFrame(state.live.sessionId, state.deps.uuid(), event));
  }
}

function handleSessionUpdate(state: AcpSessionState, wakeup: WakeupCoordinator, update: JsonRecord): void {
  const kind = stringField(update, "sessionUpdate");
  if (kind === "available_commands_update") {
    // Only an announced list is a roster; one that is not a list leaves the roster (and its gate) as it was.
    if (Array.isArray(update.availableCommands)) {
      state.commands = commandsOfUpdate(update);
      state.isRosterSettled = true;
      state.rosterSettled.resolve();
      const commands = mergeSlashCommands(state.commands, state.discovered?.commands ?? []);
      report(state, { subtype: "commands_changed", commands: commandListOf(commands) });
    }
    return;
  }
  if (kind === "usage_update") {
    const parsed = usageOfSessionUpdate(update);
    if (parsed.usage !== undefined) {
      // The context size after agy's latest model call; a turn's spend comes from its prompt result.
      noteContextSize(state, parsed.usage);
    }
    if (parsed.contextWindow !== undefined) {
      state.contextWindowOverride = parsed.contextWindow;
    }
    return;
  }
  if (state.live === undefined) {
    return;
  }
  if (!isTurnUpdate(kind)) {
    const noted = notedIn(update);
    if (noted !== undefined) {
      state.interaction.turnOutput(state.live.connection, noted);
    }
    report(state, sessionNoticeOf(update), isWorkNoticeUpdate(kind));
    return;
  }
  observeToolUpdate(state, update);
  if (state.isTurnRunning) {
    takeTurnUpdate(state, wakeup, update);
    return;
  }
  wakeup.onUnsolicitedAcpUpdate(update);
}

function takeTurnUpdate(state: AcpSessionState, wakeup: WakeupCoordinator, update: JsonRecord): void {
  if (!holdWarning(state, update)) {
    drawTurnUpdate(state, wakeup, update);
  }
}

/**
 * Hold only a possible final banner. Later model output makes the earlier text ordinary output. A call's update is
 * none: a command left in the background still reports while the model is gone.
 */
function holdWarning(state: AcpSessionState, update: JsonRecord): boolean {
  const turn = state.promptStop;
  if (
    turn === undefined ||
    state.deps.canRetryAgyDrops !== true ||
    update.sessionUpdate === "tool_call_update" ||
    !isDrawnTurnUpdate(update)
  ) {
    return false;
  }
  if (update.sessionUpdate === "agent_message_chunk") {
    const text = stringField(recordField(update, "content"), "text") ?? "";
    const combined = (turn.warning ?? "") + text;
    if (couldBeWarning(combined)) {
      turn.warning = combined;
      state.hasTurnDrawnOutput = true;
      return true;
    }
  }
  flushWarning(state);
  return false;
}

function flushWarning(state: AcpSessionState): void {
  const turn = state.promptStop;
  if (turn?.warning === undefined || state.wakeup === undefined) {
    return;
  }
  const text = turn.warning;
  turn.warning = undefined;
  turn.endBackoff?.();
  drawTurnUpdate(state, state.wakeup, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
}

/** A line ACP sends in a person's turn is drawn in it. */
function drawTurnUpdate(
  state: AcpSessionState,
  wakeup: Pick<WakeupCoordinator, "onTurnAcpUpdate">,
  update: JsonRecord,
): void {
  if (state.live === undefined) {
    return;
  }
  if (isDrawnTurnUpdate(update)) {
    state.hasTurnDrawnOutput = true;
  }
  wakeup.onTurnAcpUpdate(update);
  state.live.drawer.onUpdate(update, "acp");
  observeTurnUpdate(state, update);
  observeTurnText(state, update);
}

function isTurnUpdate(kind: string | undefined): boolean {
  return (
    kind === "tool_call" ||
    kind === "tool_call_update" ||
    kind === "agent_message_chunk" ||
    kind === "agent_thought_chunk" ||
    kind === "user_message_chunk"
  );
}

/** The initial roster belongs in system/init itself. Only consume it once the opening agent named its session. */
function takeOpeningCommands(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  opening: JsonRecord[],
  sessionId: string,
): void {
  for (const message of opening.splice(0)) {
    const params = recordField(message, "params");
    const update = recordField(params, "update");
    if (message.method !== "session/update" || update?.sessionUpdate !== "available_commands_update") {
      opening.push(message);
    } else if (params?.sessionId === undefined || params.sessionId === sessionId) {
      handleSessionUpdate(state, wakeup, update);
    }
  }
}

function handleNotification(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  method: string,
  params: JsonRecord,
): void {
  if (method !== "session/update") {
    report(state, processNoticeOf(method, params), false);
    return;
  }
  const update = recordField(params, "update");
  if (update !== undefined) {
    handleSessionUpdate(state, wakeup, update);
  }
}

export { flushWarning, handleNotification, isTurnUpdate, takeOpeningCommands };
