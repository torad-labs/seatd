import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { appendUserSessionTitle } from "../acp/acp-session-title.service.ts";
import type { CodexState } from "./codex.types.ts";
import { codexDesktopCommandReplyOf } from "./codex-desktop-commands.policy.ts";

/*
 * Session command handlers for `seatd-pipe --codex`: queued message withdrawal (`cancel_async_message`),
 * task inspection/refusal (`stop_task`, `background_tasks`), model/effort switches (`set_model`,
 * `apply_flag_settings`), `rename_session`, and explicit Desktop command fallback classification.
 */

/**
 * Why a Codex task cannot be stopped alone: Codex's app-server stops a turn's work only as a whole (`turn/interrupt`),
 * and `command/exec/terminate` reaches only a command the client started itself with `command/exec` (codex-cli
 * 0.170.0's generated protocol, November 24, 2026).
 */
const CODEX_STOP_REFUSAL =
  "stop_task is not offered on Codex: its app-server stops a turn's work only as a whole; interrupt the turn instead";

function cancelQueuedCodexMessage(state: CodexState, requestId: string, request: JsonRecord): void {
  const messageUuid = stringField(request, "message_uuid");
  if (messageUuid === undefined || messageUuid.length === 0) {
    state.deps.writeLine(controlError(requestId, "cancel_async_message: message_uuid must be a string"));
    return;
  }
  const at = state.queued.findIndex((entry) => entry.kind === "user" && entry.uuid === messageUuid);
  if (at === -1) {
    state.deps.writeLine(controlOk(requestId, { cancelled: false }));
    return;
  }
  state.queued.splice(at, 1);
  state.live?.drawer.recordQueueOperation({
    operation: "remove",
    commandUuid: messageUuid,
    content: undefined,
    reason: "cleared_on_cancel",
  });
  state.deps.writeLine(
    controlOk(
      requestId,
      wireObject([
        ["cancelled", true],
        ["message_uuid", messageUuid],
      ]),
    ),
  );
}

function handleTaskImmediateControl(
  state: CodexState,
  requestId: string,
  options: { readonly subtype: string | undefined; readonly request: JsonRecord },
): boolean {
  if (options.subtype === "stop_task") {
    const taskId = stringField(options.request, "task_id");
    if (taskId === undefined || taskId.length === 0) {
      state.deps.writeLine(controlError(requestId, "stop_task: task_id must be a string"));
      return true;
    }
    const target = state.live?.drawer.taskToStop(taskId);
    if (target === undefined || target.kind === "not_found") {
      state.deps.writeLine(controlError(requestId, `stop_task: no running task ${taskId}`));
      return true;
    }
    state.deps.writeLine(unsupportedReplyOf(requestId, CODEX_STOP_REFUSAL));
    return true;
  }
  if (options.subtype === "background_tasks") {
    const toolUseId = stringField(options.request, "tool_use_id");
    const isBackgrounded = state.live?.drawer.backgroundTasks(toolUseId) ?? false;
    if (toolUseId === undefined) {
      state.deps.writeLine(controlOk(requestId));
    } else {
      state.deps.writeLine(controlOk(requestId, { backgrounded: isBackgrounded }));
    }
    return true;
  }
  return false;
}

function applyCodexModelOrFlags(
  state: CodexState,
  requestId: string,
  options: { readonly subtype: string | undefined; readonly request: JsonRecord },
): boolean {
  if (options.subtype === "set_model") {
    const model = stringField(options.request, "model");
    if (model !== undefined && model.length > 0 && !model.startsWith(state.deps.prefix)) {
      state.deps.writeLine(controlError(requestId, `model ${model} is not served by this Codex session`));
      return true;
    }
    if (model !== undefined && model.length > 0) {
      state.currentModel = model;
    }
    state.deps.writeLine(controlOk(requestId));
    return true;
  }
  if (options.subtype === "apply_flag_settings") {
    const effort = stringField(recordField(options.request, "settings"), "effortLevel");
    if (effort !== undefined && effort.length > 0) {
      state.effort = effort;
    }
    state.deps.writeLine(controlOk(requestId));
    return true;
  }
  return false;
}

async function handleCodexDesktopCommand(
  state: CodexState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const subtype = stringField(request, "subtype");
  if (subtype === "rename_session") {
    const title = stringField(request, "title")?.trim() ?? "";
    const { live } = state;
    if (title.length === 0) {
      state.deps.writeLine(controlError(requestId, "rename_session: title must be a non-empty string"));
      return;
    }
    const sessionId = live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
    const transcript = live?.transcript ?? state.deps.openTranscript(sessionId);
    const userTitle = { name: title, since: state.deps.now() };
    await appendUserSessionTitle(transcript, { sessionId, title: userTitle });
    if (
      live === undefined &&
      state.resumeSessionId === undefined &&
      state.deps.launch.sessionId === undefined
    ) {
      state.pendingSessionTitle = userTitle;
    }
    await state.sessionRecord.rename?.(userTitle);
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  state.deps.writeLine(codexDesktopCommandReplyOf(requestId, subtype));
}

export {
  applyCodexModelOrFlags,
  cancelQueuedCodexMessage,
  handleCodexDesktopCommand,
  handleTaskImmediateControl,
};
