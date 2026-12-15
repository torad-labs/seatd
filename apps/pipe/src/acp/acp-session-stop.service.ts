import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { stopOwnedSchedule } from "./acp-owned-schedule-mcp.service.ts";
import type { CommandStop, ConnectionLaunches } from "./acp-session-deps.types.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";

/*
 * A subagent cancel is a notification addressed to the conversation named by its spawn. A successful flush
 * answers Desktop's request, but only the agent's lifecycle updates can tell Desktop how the task ended.
 * A command stop confirmed by its owner updates only the drawer that requested it, never its replacement.
 */

/** Why a command stop signalled nothing, by what it found. */
const NOT_STOPPED: Readonly<Record<Exclude<CommandStop, "stopped">, string>> = {
  none: "stop_task: the command is no longer running",
  ambiguous: "stop_task: more than one command could belong to this task, so nothing was stopped",
  unidentified: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
};

function stoppedReply(
  state: AcpSessionState,
  stop: { readonly live: LiveSession; readonly requestId: string },
  task: { readonly taskId: string; readonly knownAs?: readonly string[] | undefined },
): void {
  if (state.live === stop.live) {
    stop.live.drawer.endStoppedTask(task.taskId, task.knownAs);
  }
  state.deps.writeLine(controlOk(stop.requestId));
}

async function cancelConversation(
  state: AcpSessionState,
  live: LiveSession,
  requestId: string,
  conversationId: string,
): Promise<void> {
  const sent = await live.connection.notifyFlushed?.("session/cancel", { sessionId: conversationId });
  if (sent === true) {
    state.deps.writeLine(controlOk(requestId, { message: "Subagent cancellation requested." }));
  } else {
    state.deps.writeLine(
      controlError(requestId, "stop_task: could not send the subagent cancellation request"),
    );
  }
}

/** Stops through the witness of the connection that ran the command, which no other connection's calls reach. */
async function stopCommandTask(
  state: AcpSessionState,
  stop: { readonly live: LiveSession; readonly requestId: string },
  target: { readonly taskId: string; readonly command: string | undefined },
  launches: ConnectionLaunches | undefined,
): Promise<void> {
  const { requestId } = stop;
  if (launches === undefined) {
    state.deps.writeLine(controlError(requestId, NOT_STOPPED.unidentified));
    return;
  }
  const { outcome, knownAs } = await launches.stopCommand({
    taskId: target.taskId,
    command: target.command,
  });
  if (outcome !== "stopped") {
    state.deps.writeLine(controlError(requestId, NOT_STOPPED[outcome]));
    return;
  }
  stoppedReply(state, stop, { taskId: target.taskId, knownAs });
}

/** Answers Desktop for the particular task it named. */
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
    await stopCommandTask(state, { live, requestId }, target, live.connection.launches);
    return;
  }
  if (target.conversationId === undefined) {
    live.drawer.stopSubagentWhenKnown(target.taskId, {
      stop: (conversationId: string): void =>
        trackImmediate(state, cancelConversation(state, live, requestId, conversationId), { requestId }),
      abandon: (): void => {
        state.deps.writeLine(
          controlError(
            requestId,
            "stop_task: the subagent's conversation is not known, so it was not stopped; ask Gemini to stop it",
          ),
        );
      },
    });
    return;
  }
  await cancelConversation(state, live, requestId, target.conversationId);
}

export { handleStopTaskControl };
