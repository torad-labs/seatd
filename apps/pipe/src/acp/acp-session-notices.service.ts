import type { JsonRecord } from "./acp.types.ts";
import { isBackendDrop, noticeIn } from "./acp-agy-recovery.policy.ts";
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
import type { LiveSession } from "./acp-open.service.ts";
import { noteContextSize } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { mergeSlashCommands } from "./acp-skills.policy.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import { showSteered } from "./acp-turn-prompt.service.ts";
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

/** More that `agy` says or calls. A call's update is not: a command in the background reports while the model is gone. */
function isOutput(update: JsonRecord): boolean {
  return update.sessionUpdate !== "tool_call_update" && isDrawnTurnUpdate(update);
}

/** The notice that `agy`'s backend dropped a call, when `update` is one the session can go on past. */
function dropIn(state: AcpSessionState, update: JsonRecord): string | undefined {
  const text = stringField(recordField(update, "content"), "text") ?? "";
  const isMessage = update.sessionUpdate === "agent_message_chunk";
  if (state.deps.canRetryAgyDrops === true && isMessage && isBackendDrop(text)) {
    return text;
  }
  return undefined;
}

/**
 * An update of a person's turn. The notice that a call was dropped is kept back, as the turn may go on past it
 * (`recoverBackendDrop`), and is drawn once `agy` goes past it by itself (`passDrop`). A message `agy` read says
 * nothing of that, as its record can come after the call made on it was dropped too: it waits with the notice
 * (`showSteered`).
 */
function takeTurnUpdate(state: AcpSessionState, wakeup: WakeupCoordinator, update: JsonRecord): void {
  const turn = state.promptStop;
  if (turn !== undefined && isOutput(update)) {
    const drop = dropIn(state, update);
    if (drop !== undefined) {
      // In place of the last notice, if one was kept back: a message read since is shown before this one.
      turn.drop = undefined;
      showSteered(state);
      turn.drop = drop;
      state.hasTurnDrawnOutput = true;
      wakeup.onTurnAcpUpdate(update);
      return;
    }
    if (turn.endBackoff !== undefined) {
      // The turn's prompt is over: `agy` is at work by itself, as on a task's report, in a turn of its own.
      moveTurn(state, "answered");
      turn.endBackoff();
      wakeup.onUnsolicitedAcpUpdate(update);
      return;
    }
    passDrop(state);
  }
  drawTurnUpdate(state, wakeup, update);
}

/** What `agy` says next is a message of its own, and what it said before is no part of the turn's reply. */
function startReply(state: AcpSessionState, live: LiveSession): void {
  live.drawer.flushOpenMessage("pause_turn");
  state.interaction.restartReply(live.connection, "");
  state.hookState.lastAssistantText = "";
}

/** More of the turn is about to be drawn: a notice kept back comes first, as `agy` went past it by itself. */
function passDrop(state: AcpSessionState): void {
  if (state.live !== undefined && state.promptStop?.drop !== undefined) {
    drawDrop(state);
    startReply(state, state.live);
  }
}

/** Draws the notice kept back, if there is one: the turn ends on it, or `agy` went past it. */
function drawDrop(state: AcpSessionState): void {
  const turn = state.promptStop;
  if (turn?.drop === undefined || state.wakeup === undefined) {
    return;
  }
  const text = turn.drop;
  turn.drop = undefined;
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
  if (update.sessionUpdate === "agent_message_chunk") {
    state.steer.isNoticeLast =
      noticeIn(stringField(recordField(update, "content"), "text") ?? "") !== undefined;
  }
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

export { drawDrop, handleNotification, isTurnUpdate, passDrop, startReply, takeOpeningCommands };
