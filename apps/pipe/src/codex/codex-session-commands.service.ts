import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { flagWriteOf, settingsAnswerOf } from "../acp/acp-flag-settings.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { appliedReplyOf, settingsRefusalOf } from "../acp/acp-refusal-names.policy.ts";
import { sessionTranscriptOf } from "../acp/acp-session-commands.service.ts";
import { appendUserSessionTitle } from "../acp/acp-session-title.service.ts";
import { ownNameOf } from "../translators/desktop-task-row-call.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { declineApprovals } from "./codex-asks.service.ts";
import { stopCommand } from "./codex-background.service.ts";
import { unpromptedDecisionOf } from "./codex-permission.policy.ts";
import { applyCodexPermissions } from "./codex-session-folders.service.ts";
import { withdrawSentNow } from "./codex-stop.service.ts";
import { answerCodexStop } from "./codex-stop-answer.service.ts";
import { stopStep } from "./codex-stop-step.service.ts";

/*
 * Handlers for the requests a Codex session serves itself (`codex-request-decisions.policy.ts` says when each runs):
 * withdrawing a message Codex was not given (`cancel_async_message`), tasks (`stop_task`, `background_tasks`), checkpoints
 * (`rewind_files`), model and effort (`set_model`, `apply_flag_settings`, `get_settings`), mode (`set_permission_mode`)
 * and `rename_session`. Connectors are `codex-session-servers.service.ts`, folders `codex-session-folders.service.ts`.
 */

function withdrawnReplyOf(requestId: string, messageUuid: string): JsonRecord {
  return controlOk(
    requestId,
    wireObject([
      ["cancelled", true],
      ["message_uuid", messageUuid],
    ]),
  );
}

function cancelQueuedCodexMessage(state: CodexState, { requestId, request }: CodexAsked): void {
  const messageUuid = stringField(request, "message_uuid");
  if (messageUuid === undefined || messageUuid.length === 0) {
    state.deps.writeLine(controlError(requestId, "cancel_async_message: message_uuid must be a string"));
    return;
  }
  const { inFlight } = state;
  if (inFlight?.uuid === messageUuid && inFlight.stage === "preparing") {
    // Desktop was not told it started: nothing more is done with it.
    inFlight.stage = "withdrawn";
    state.deps.writeLine(withdrawnReplyOf(requestId, messageUuid));
    return;
  }
  const at = state.queued.findIndex((entry) => entry.kind === "user" && entry.uuid === messageUuid);
  if (at === -1) {
    state.deps.writeLine(controlOk(requestId, { cancelled: false }));
    return;
  }
  state.queued.splice(at, 1);
  withdrawSentNow(state, messageUuid);
  state.live?.drawer.recordQueueOperation({
    operation: "remove",
    commandUuid: messageUuid,
    content: undefined,
    reason: "cleared_on_cancel",
  });
  state.deps.writeLine(withdrawnReplyOf(requestId, messageUuid));
}

function stopCodexTask(state: CodexState, { requestId, request }: CodexAsked): void {
  const taskId = stringField(request, "task_id");
  if (taskId === undefined || taskId.length === 0) {
    state.deps.writeLine(controlError(requestId, "stop_task: task_id must be a string"));
    return;
  }
  if (stopCommand(state, requestId, taskId)) {
    return;
  }
  const { live } = state;
  if (live === undefined || live.drawer.taskToStop(taskId).kind === "not_found") {
    answerCodexStop(state, live, { requestId, why: `no running task ${taskId}` });
    return;
  }
  stopStep(state, live, { requestId, id: taskId });
}

/**
 * The drawer's name for what Desktop names by a tool use. Desktop knows a command left running by the call it drew,
 * and the drawer by the task's name (`desktop-task-row-call.policy.ts`). A step whose command is in its turn again is
 * asked of as itself.
 */
function drawerNameOf(state: CodexState, toolUse: string): string {
  const command = state.live?.commands.get(toolUse);
  const isOpenAgain = command !== undefined && command.task === undefined;
  return ownNameOf(state.taskCalls, { toolUse, isOpenAgain });
}

function answerCodexBackgroundTasks(state: CodexState, { requestId, request }: CodexAsked): void {
  const toolUseId = stringField(request, "tool_use_id");
  let named = toolUseId;
  if (toolUseId !== undefined) {
    named = drawerNameOf(state, toolUseId);
  }
  const isBackgrounded = state.live?.drawer.backgroundingOf({ toolUseId: named }).isReleased ?? false;
  if (toolUseId === undefined) {
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  state.deps.writeLine(controlOk(requestId, { backgrounded: isBackgrounded }));
}

function answerCodexRewindFiles(state: CodexState, { requestId }: CodexAsked): void {
  state.deps.writeLine(
    controlOk(requestId, { canRewind: false, error: "codex keeps no checkpoints of the files it changed" }),
  );
}

function setCodexPermissionMode(state: CodexState, { requestId, request }: CodexAsked): void {
  const mode = stringField(request, "mode");
  if (mode === undefined || mode.length === 0) {
    state.deps.writeLine(controlError(requestId, "set_permission_mode: mode must be a string"));
    return;
  }
  state.permissionMode = mode;
  // A mode that declines every approval declines the open ones too, before Desktop hears the mode applied: none can be
  // allowed after it.
  if (unpromptedDecisionOf(mode) === "decline") {
    declineApprovals(state);
  }
  state.deps.writeLine(controlOk(requestId));
}

function setCodexModel(state: CodexState, { requestId, request }: CodexAsked): void {
  const model = stringField(request, "model");
  if (model !== undefined && model.length > 0 && !model.startsWith(state.deps.prefix)) {
    state.deps.writeLine(controlError(requestId, `model ${model} is not served by this Codex session`));
    return;
  }
  if (model !== undefined && model.length > 0) {
    state.currentModel = model;
  }
  state.deps.writeLine(controlOk(requestId));
}

/**
 * A settings write is answered as the agy translator answers one (`acp-settings-write.service.ts`): an effort is applied
 * whatever rides along, the reply names what is not, by key and permission kind and never by value, and a write of which
 * nothing is taken is refused. Codex has no Ultracode, which `get_settings` tells Desktop; the key is taken as asked and
 * changes nothing. Of a permissions write Codex takes the folders and none of the rules (`applyCodexPermissions`).
 */
function applyCodexFlags(state: CodexState, { requestId, request }: CodexAsked): void {
  const settings = recordField(request, "settings");
  const write = flagWriteOf(settings);
  if (write.effort !== undefined) {
    state.effort = write.effort;
  }
  if (settings?.permissions !== undefined) {
    applyCodexPermissions(state, requestId, settings);
    return;
  }
  if (!write.isTaken) {
    state.deps.writeLine(unsupportedReplyOf(requestId, settingsRefusalOf(request.settings)));
    return;
  }
  state.deps.writeLine(controlOk(requestId, appliedReplyOf({ keys: write.notTaken })));
}

function writeCodexSettings(state: CodexState, { requestId }: CodexAsked): void {
  const { currentModel: model, effort, permissionMode } = state;
  state.deps.writeLine(controlOk(requestId, settingsAnswerOf({ model, effort, permissionMode })));
}

async function renameCodexSession(state: CodexState, { requestId, request }: CodexAsked): Promise<void> {
  const title = stringField(request, "title")?.trim() ?? "";
  const { live } = state;
  if (title.length === 0) {
    state.deps.writeLine(controlError(requestId, "rename_session: title must be a non-empty string"));
    return;
  }
  const { sessionId, transcript } = sessionTranscriptOf(state);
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
}

export {
  answerCodexBackgroundTasks,
  answerCodexRewindFiles,
  applyCodexFlags,
  cancelQueuedCodexMessage,
  renameCodexSession,
  setCodexModel,
  setCodexPermissionMode,
  stopCodexTask,
  writeCodexSettings,
};
