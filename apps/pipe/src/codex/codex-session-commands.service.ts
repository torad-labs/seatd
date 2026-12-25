import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "../acp/acp-desktop-commands.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { flagWriteOf, settingsAnswerOf } from "../acp/acp-flag-settings.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { settingsRefusalOf, unappliedPermissionsRefusalOf } from "../acp/acp-refusal-names.policy.ts";
import { appendUserSessionTitle } from "../acp/acp-session-title.service.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { stopCommand } from "./codex-background.service.ts";
import { dropApprovals } from "./codex-events.service.ts";
import { unpromptedDecisionOf } from "./codex-permission.policy.ts";
import { takePermissionFolders } from "./codex-session-folders.service.ts";
import { withdrawSentNow } from "./codex-stop.service.ts";

/*
 * Handlers for the requests a Codex session serves itself (`codex-request-decisions.policy.ts` says when each runs):
 * withdrawing a queued message (`cancel_async_message`), tasks (`stop_task`, `background_tasks`), checkpoints
 * (`rewind_files`), model and effort (`set_model`, `apply_flag_settings`, `get_settings`), mode (`set_permission_mode`)
 * and `rename_session`. Connectors are `codex-session-servers.service.ts`, folders `codex-session-folders.service.ts`.
 */

/**
 * Why a task of the running turn cannot be stopped alone: Codex's app-server stops a turn's work only as a whole
 * (`turn/interrupt`), and `command/exec/terminate` reaches only a command the client started itself with
 * `command/exec` (codex-cli 0.170.0's generated protocol, November 24, 2026). A command that outlived its turn can be
 * (`codex-background.service.ts`).
 */
const CODEX_STOP_REFUSAL =
  "stop_task: Codex stops a running turn's work only as a whole; interrupt the turn instead";

/** The translator's name in a refusal that says what Codex does not apply. */
const CODEX_NAME = "Codex";

function cancelQueuedCodexMessage(state: CodexState, { requestId, request }: CodexAsked): void {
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
  withdrawSentNow(state, messageUuid);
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

function stopCodexTask(state: CodexState, { requestId, request }: CodexAsked): void {
  const taskId = stringField(request, "task_id");
  if (taskId === undefined || taskId.length === 0) {
    state.deps.writeLine(controlError(requestId, "stop_task: task_id must be a string"));
    return;
  }
  const target = state.live?.drawer.taskToStop(taskId);
  if (target === undefined || target.kind === "not_found") {
    state.deps.writeLine(controlError(requestId, `stop_task: no running task ${taskId}`));
    return;
  }
  stopCommand(state, requestId, target.taskId)
    .then((isTaken) => {
      if (!isTaken) {
        state.deps.writeLine(unsupportedReplyOf(requestId, CODEX_STOP_REFUSAL));
      }
    })
    .catch((error: unknown) => {
      state.deps.writeLine(controlError(requestId, `stop_task: ${describeError(error)}`));
    });
}

function answerCodexBackgroundTasks(state: CodexState, { requestId, request }: CodexAsked): void {
  const toolUseId = stringField(request, "tool_use_id");
  const isBackgrounded = state.live?.drawer.backgroundTasks(toolUseId) ?? false;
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
    dropApprovals(state, "dont-ask");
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
 * A settings write is answered as the agy translator answers one (`acp-flag-settings.policy.ts`): an effort is
 * applied, alone or with the Ultracode setting Desktop pushes beside it, and every other write is refused whole by the
 * names of its keys and permission kinds, never their values. Codex has no Ultracode, which `get_settings` tells
 * Desktop; the key is taken as asked and changes nothing. A permissions write of folders alone is applied. Codex
 * applies none of Claude Code's permission rules, so one that holds a rule is refused, even the start-session launch
 * rule the agy translator takes.
 */
function applyCodexFlags(state: CodexState, { requestId, request }: CodexAsked): void {
  const settings = recordField(request, "settings");
  if (settings?.permissions !== undefined) {
    if (takePermissionFolders(state, settings)) {
      state.deps.writeLine(controlOk(requestId));
      return;
    }
    state.deps.writeLine(unsupportedReplyOf(requestId, unappliedPermissionsRefusalOf(settings, CODEX_NAME)));
    return;
  }
  const write = flagWriteOf(settings);
  if (write === undefined) {
    state.deps.writeLine(unsupportedReplyOf(requestId, settingsRefusalOf(request.settings)));
    return;
  }
  // Ultracode alone changes nothing Codex holds: it has none.
  if (write.effort !== undefined) {
    state.effort = write.effort;
  }
  state.deps.writeLine(controlOk(requestId));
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
