import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { stopOwnedSchedule } from "./acp-owned-schedule-mcp.service.ts";
import type { CommandStop } from "./acp-session-deps.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Desktop's `stop_task` on `agy`, as a native session answers it: the one task stops, the turn and every other task
 * go on, and Desktop sees the task end as stopped. A subagent is its own `agy` conversation, which `session/cancel`
 * with its id stops alone, with the command it is running, whether it has begun or not (measured with agy 1.5.22,
 * December 2, 2026). One whose conversation is not known yet is stopped, and the stop answered, the moment it is. A
 * command is stopped by signalling the process group `agy` runs it in. The reply says what was done, and an error says why nothing was.
 */

/** Why a command stop signalled nothing, by what it found. */
const NOT_STOPPED: Readonly<Record<Exclude<CommandStop, "stopped">, string>> = {
  none: "stop_task: the command is no longer running",
  ambiguous: "stop_task: two running commands match this one, so neither was stopped",
  unidentified: "stop_task: this command's process could not be identified, so nothing was stopped",
};

function stoppedReply(
  state: AcpSessionState,
  requestId: string,
  task: { readonly taskId: string; readonly knownAs?: readonly string[] | undefined },
): void {
  state.live?.drawer.endStoppedTask(task.taskId, task.knownAs);
  state.deps.writeLine(controlOk(requestId));
}

async function stopCommandTask(
  state: AcpSessionState,
  requestId: string,
  target: { readonly taskId: string; readonly command: string | undefined },
): Promise<void> {
  if (state.deps.stopCommand === undefined) {
    state.deps.writeLine(controlError(requestId, "stop_task: this command's process cannot be found"));
    return;
  }
  const { outcome, knownAs } = await state.deps.stopCommand({
    taskId: target.taskId,
    command: target.command,
  });
  if (outcome !== "stopped") {
    state.deps.writeLine(controlError(requestId, NOT_STOPPED[outcome]));
    return;
  }
  stoppedReply(state, requestId, { taskId: target.taskId, knownAs });
}

/** Stops the task Desktop names, and ends it as stopped (`endStoppedTask`). */
async function handleStopTaskControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const taskId = stringField(request, "task_id");
  if (taskId === undefined || taskId.length === 0) {
    state.deps.writeLine(controlError(requestId, "stop_task: task_id must be a string"));
    return;
  }
  if (stopOwnedSchedule(state, taskId)) {
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  const { live } = state;
  const target = live?.drawer.taskToStop(taskId);
  if (live === undefined || target === undefined || target.kind === "not_found") {
    state.deps.writeLine(controlError(requestId, `stop_task: no running task ${taskId}`));
    return;
  }
  if (target.kind === "native_schedule") {
    state.deps.writeLine(
      controlError(
        requestId,
        `stop_task: Ask Gemini to stop schedule ${target.taskId}; Seatd has no direct cancel for this agy schedule.`,
      ),
    );
    return;
  }
  if (target.kind === "command") {
    await stopCommandTask(state, requestId, target);
    return;
  }
  if (target.conversationId === undefined) {
    live.drawer.stopSubagentWhenKnown(target.taskId, {
      stop: (conversationId: string): void => {
        live.connection.notify("session/cancel", { sessionId: conversationId });
        stoppedReply(state, requestId, { taskId: target.taskId });
      },
      abandon: (): void => {
        state.deps.writeLine(
          controlError(
            requestId,
            "stop_task: the subagent's conversation is not known, so it was not stopped",
          ),
        );
      },
    });
    return;
  }
  live.connection.notify("session/cancel", { sessionId: target.conversationId });
  stoppedReply(state, requestId, { taskId: target.taskId });
}

export { handleStopTaskControl };
