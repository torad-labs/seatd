import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { arrayField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexAgent, CodexCommand, CodexState, LiveCodex, TerminalEnd } from "./codex.types.ts";
import type { StartedTurn } from "./codex-running-turn.policy.ts";

/*
 * What Codex goes on running after the turn that started it: commands and subagents.
 *
 * Codex ends a turn while a command it started is still `inProgress`, and says `item/completed` for it whenever it
 * ends, in any later turn or between two. So a command still open when its turn ends is let go as a task of its own,
 * the way agy says it of one: its call is answered with the task's name, and the task ends with Codex's word on the
 * command.
 *
 * A subagent is a thread of its own, whose items and turns come on the same connection as the session's. It works
 * while a turn of its own runs, which Codex completes whatever ends it, and the step that gave it work names it.
 */

const NOT_STOPPED: Readonly<Record<Exclude<TerminalEnd, "ended">, string>> = {
  refused: "Codex says the command is no longer running",
  running: "the command was ended by force and is still running",
  unseen: "Codex says it ended the command, but its processes could not be seen to be gone",
};

const TASK_LIMIT = 120;

/** Notes the step `threadId` started when it is a command: only a command has a terminal. */
function noteCommandStarted(live: LiveCodex, threadId: string | undefined, step: JsonRecord): void {
  const id = stringField(step, "id");
  const terminal = stringField(step, "processId");
  if (threadId !== undefined && id !== undefined && terminal !== undefined) {
    const command = stringField(step, "command") ?? "";
    live.commands.set(id, { threadId, terminal, command, task: undefined });
  }
}

function agentOf(live: LiveCodex, threadId: string): CodexAgent {
  const agent = live.agents.get(threadId) ?? { task: undefined, turn: undefined };
  live.agents.set(threadId, agent);
  return agent;
}

/** Notes what a finished step gave a subagent to do, by its prompt or, where Codex gives none, the subagent's name. */
function noteAgentTask(live: LiveCodex, step: JsonRecord): void {
  const task = stringField(step, "prompt") ?? stringField(step, "agentPath");
  if (task === undefined) {
    return;
  }
  for (const threadId of [...arrayField(step, "receiverThreadIds"), step.agentThreadId]) {
    if (typeof threadId === "string") {
      agentOf(live, threadId).task = task.replace(/\s+/gu, " ").trim();
    }
  }
}

/** Notes the `turn` that `threadId` started, or that its turn is over. True when it is a subagent's turn. */
function noteAgentTurn(
  live: LiveCodex,
  threadId: string | undefined,
  turn: StartedTurn | undefined,
): boolean {
  if (threadId === undefined || threadId === live.threadId) {
    return false;
  }
  agentOf(live, threadId).turn = turn;
  return true;
}

/**
 * What ending Codex would end, each by an id of its own and as the person is told it: the subagents that work, and
 * the commands, those of a working subagent left out as part of its work.
 */
function runningWorkOf(live: LiveCodex): ReadonlyMap<string, string> {
  const agents = [...live.agents].filter(([, { turn }]) => turn !== undefined);
  const working = new Set(agents.map(([threadId]) => threadId));
  const commands = [...live.commands].filter(([, { threadId }]) => !working.has(threadId));
  return new Map([
    ...commands.map(([id, { command }]): [string, string] => [id, command]),
    ...agents.map(([threadId, { task }]): [string, string] => [threadId, agentShownAs(task)]),
  ]);
}

function agentShownAs(task: string | undefined): string {
  if (task === undefined) {
    return "a subagent";
  }
  if (task.length > TASK_LIMIT) {
    return `a subagent (${task.slice(0, TASK_LIMIT)}…)`;
  }
  return `a subagent (${task})`;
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

/** Ends a command by Codex's own request, and says what was seen of it. */
async function terminateCommand(live: LiveCodex, command: CodexCommand): Promise<TerminalEnd> {
  const { connection } = live;
  const { threadId, terminal: processId } = command;
  const terminate = async (): Promise<boolean> => {
    const answer = await connection.request("thread/backgroundTerminals/terminate", { threadId, processId });
    return answer.kind === "result" && answer.result.terminated === true;
  };
  live.stopping.add(command);
  try {
    if (connection.endTerminal === undefined) {
      await terminate();
      return "unseen";
    }
    return await connection.endTerminal(terminate);
  } finally {
    live.stopping.delete(command);
  }
}

/** Ends a command Codex left running, and tells Desktop's task list what was seen of it. */
async function endLeftCommand(live: LiveCodex, command: CodexCommand, task: string): Promise<TerminalEnd> {
  const { drawer } = live;
  let end: TerminalEnd;
  try {
    end = await terminateCommand(live, command);
  } catch (error) {
    if (command.end !== undefined) {
      drawer.completeExternalTask(task, command.end);
    }
    throw error;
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
    state.deps.writeLine(controlError(requestId, `stop_task: ${NOT_STOPPED[end]}`));
    live.drawer.relistBackgroundTasks();
  }
  state.wake();
  return true;
}

export {
  endCommand,
  endLeftCommand,
  NOT_STOPPED,
  noteAgentTask,
  noteAgentTurn,
  noteCommandStarted,
  releaseCommands,
  runningWorkOf,
  stopCommand,
  terminateCommand,
};
