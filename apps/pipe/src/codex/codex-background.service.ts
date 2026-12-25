import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import type { CodexCommand, CodexState, LiveCodex, TerminalEnd } from "./codex.types.ts";

/*
 * Commands Codex goes on running after the turn that started them. Codex ends a turn while such a command is still
 * `inProgress`, and says `item/completed` for it whenever it ends, in any later turn or between two. So a command
 * still open when its turn ends is let go as a task of its own, the way agy says it of one: its call is answered with
 * the task's name, and the task ends with Codex's word on the command.
 */

const NOT_STOPPED: Readonly<Record<Exclude<TerminalEnd, "ended">, string>> = {
  refused: "stop_task: Codex says the command is no longer running",
  running: "stop_task: the command was ended by force and is still running",
  unseen: "stop_task: Codex says it ended the command, but its processes could not be seen to be gone",
};

/** Notes the step when it is a command: only a command has a terminal. */
function noteCommandStarted(live: LiveCodex, step: JsonRecord): void {
  const id = stringField(step, "id");
  const terminal = stringField(step, "processId");
  if (id !== undefined && terminal !== undefined) {
    const command = stringField(step, "command") ?? "";
    live.commands.set(id, { terminal, command, task: undefined });
  }
}

/** The turn is over: each command it leaves running becomes a task. Called while the turn can still be drawn in. */
function releaseCommands(live: LiveCodex): void {
  for (const [id, command] of live.commands) {
    if (command.task === undefined) {
      command.task = `${live.threadId}/task-${command.terminal}`;
      live.drawer.onUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
        rawOutput:
          `Tool is running as a background task with task id: ${command.task}\n` +
          `Task Description: ${command.command}`,
      });
    }
  }
}

/** Codex says a command ended. True when it was a task's, whose end is told here and not in a turn. */
function endCommand(live: LiveCodex, id: string, end: { isError: boolean; text: string }): boolean {
  const command = live.commands.get(id);
  live.commands.delete(id);
  if (command?.task === undefined) {
    return false;
  }
  let status: "completed" | "failed" = "completed";
  if (end.isError) {
    status = "failed";
  }
  command.end = { status, summary: end.text };
  if (!live.stopping.has(command)) {
    live.drawer.completeExternalTask(command.task, command.end);
  }
  return true;
}

/** Ends a command Codex left running, and tells Desktop's task list what was seen of it. */
async function endLeftCommand(live: LiveCodex, command: CodexCommand, task: string): Promise<TerminalEnd> {
  const { threadId, connection, drawer } = live;
  const processId = command.terminal;
  const terminate = async (): Promise<boolean> => {
    const answer = await connection.request("thread/backgroundTerminals/terminate", { threadId, processId });
    return answer.kind === "result" && answer.result.terminated === true;
  };
  live.stopping.add(command);
  let end: TerminalEnd = "unseen";
  try {
    if (connection.endTerminal === undefined) {
      await terminate();
    } else {
      end = await connection.endTerminal(terminate);
    }
  } catch (error) {
    if (command.end !== undefined) {
      drawer.completeExternalTask(task, command.end);
    }
    throw error;
  } finally {
    live.stopping.delete(command);
  }
  if (end === "ended") {
    drawer.endStoppedTask(task);
  } else if (end === "refused" && command.end !== undefined) {
    // It ended by itself as it was being stopped, and Codex has said how.
    drawer.completeExternalTask(task, command.end);
  } else if (![...live.commands.values()].includes(command)) {
    // Codex has let the command go and will say nothing more of it, so how it ended is nobody's to say.
    drawer.completeExternalTask(task, { status: "unreported", summary: NOT_STOPPED[end] });
  }
  return end;
}

/** Ends the command of a task, and answers Desktop with what was seen of it. False when no command has the task. */
async function stopCommand(state: CodexState, requestId: string, task: string): Promise<boolean> {
  const { live } = state;
  const command = [...(live?.commands.values() ?? [])].find((one) => one.task === task);
  if (live === undefined || command === undefined) {
    return false;
  }
  if (live.stopping.has(command)) {
    state.deps.writeLine(controlError(requestId, "stop_task: the command is already being stopped"));
    return true;
  }
  const end = await endLeftCommand(live, command, task);
  if (end === "ended") {
    state.deps.writeLine(controlOk(requestId));
  } else {
    state.deps.writeLine(controlError(requestId, NOT_STOPPED[end]));
    live.drawer.relistBackgroundTasks();
  }
  state.wake();
  return true;
}

export { endCommand, endLeftCommand, noteCommandStarted, releaseCommands, stopCommand };
