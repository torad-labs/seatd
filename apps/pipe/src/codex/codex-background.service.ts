import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { arrayField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexLineState, CodexState, LiveCodex } from "./codex.types.ts";
import { nameCommandOutput } from "./codex-command-output.service.ts";
import type { CodexAgent, CodexCommand, TerminalEnd } from "./codex-running.types.ts";
import type { StartedTurn } from "./codex-running-turn.policy.ts";

/*
 * What Codex goes on running after the turn that started it: commands and subagents.
 *
 * Codex ends a turn while a command it started is still `inProgress`, and says `item/completed` for it whenever it
 * ends, in any later turn or between two. So a command still open when its turn ends is let go as a task of its own,
 * the way agy says it of one: its call is answered with the task's name, and the task ends with Codex's word on the
 * command. A command is stopped alone the same way in its turn and after it.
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
    live.commands.set(id, {
      threadId,
      terminal,
      command,
      task: undefined,
      stopping: undefined,
      end: undefined,
    });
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
 * the commands Codex has not said are over, those of a working subagent left out as part of its work.
 */
function runningWorkOf(live: LiveCodex): ReadonlyMap<string, string> {
  const agents = [...live.agents].filter(([, { turn }]) => turn !== undefined);
  const working = new Set(agents.map(([threadId]) => threadId));
  const commands = [...live.commands].filter(
    ([, { threadId, end }]) => end === undefined && !working.has(threadId),
  );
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
function releaseCommands(state: CodexLineState, live: LiveCodex): void {
  for (const [id, command] of live.commands) {
    if (command.task === undefined && command.end === undefined) {
      command.task = `${live.threadId}/task-${command.terminal}`;
      nameCommandOutput(state, id, command.task);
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

/**
 * Codex says a command ended. True when it was a task's, whose end is told here and not in a turn. A command being
 * stopped is kept until its stop is over, for whoever asks for the same stop meanwhile. One that fails in its turn
 * while it is being stopped is the stop's doing, so its row ends as stopped with the result Codex gives the call.
 */
function endCommand(live: LiveCodex, id: string, end: { isError: boolean; text: string }): boolean {
  const command = live.commands.get(id);
  if (command === undefined) {
    return false;
  }
  let status: "completed" | "failed" = "completed";
  if (end.isError) {
    status = "failed";
  }
  command.end = { status, summary: end.text };
  if (command.stopping === undefined) {
    live.commands.delete(id);
  } else if (command.task === undefined && end.isError) {
    live.drawer.endStoppedTask(id);
  }
  if (command.task === undefined) {
    return false;
  }
  if (command.stopping === undefined) {
    live.drawer.completeExternalTask(command.task, command.end);
  }
  return true;
}

/** Ends the command in its terminal, and its row by what was seen of it. */
async function endTerminalOf(live: LiveCodex, id: string, command: CodexCommand): Promise<TerminalEnd> {
  const { connection, drawer } = live;
  const { threadId, terminal: processId } = command;
  const terminate = async (): Promise<boolean> => {
    const answer = await connection.request("thread/backgroundTerminals/terminate", { threadId, processId });
    return answer.kind === "result" && answer.result.terminated === true;
  };
  let end: TerminalEnd = "unseen";
  try {
    if (connection.endTerminal === undefined) {
      await terminate();
    } else {
      end = await connection.endTerminal(terminate);
    }
  } catch (error) {
    if (command.task !== undefined && command.end !== undefined) {
      drawer.completeExternalTask(command.task, command.end);
    }
    throw error;
  } finally {
    command.stopping = undefined;
    if (command.end !== undefined) {
      live.commands.delete(id);
    }
  }
  if (end === "ended") {
    // The turn may have ended meanwhile, and left the command as a task.
    drawer.endStoppedTask(command.task ?? id);
    return end;
  }
  if (command.task !== undefined && command.end !== undefined) {
    if (end === "refused") {
      // It ended by itself as it was being stopped, and Codex has said how.
      drawer.completeExternalTask(command.task, command.end);
    } else {
      // Codex has let the command go and will say nothing more of it, so how it ended is nobody's to say.
      drawer.completeExternalTask(command.task, { status: "unreported", summary: NOT_STOPPED[end] });
    }
  }
  drawer.relistBackgroundTasks();
  return end;
}

/** Ends the command of step `id`, and says what was seen of it. One already being ended is ended once, for whoever asks. */
function endCommandAlone(live: LiveCodex, id: string, command: CodexCommand): Promise<TerminalEnd> {
  command.stopping ??= endTerminalOf(live, id, command);
  return command.stopping;
}

function isStoppingCommand(live: LiveCodex): boolean {
  return [...live.commands.values()].some(({ stopping }) => stopping !== undefined);
}

/**
 * Stops the command Desktop knows as `name`, by its task once its turn left it running and by its step until then:
 * Codex numbers a command's terminal as it starts it, and ends it by that number in its turn as after it. Answers
 * Desktop with what was seen of it; a stop asked again while one is under way is that stop. False when `name` is no
 * running command.
 */
function stopCommand(state: CodexState, requestId: string, name: string): boolean {
  const { live } = state;
  const found = [...(live?.commands ?? [])].find(([step, one]) => one.task === name || step === name);
  if (live === undefined || found === undefined) {
    return false;
  }
  const [id, command] = found;
  endCommandAlone(live, id, command)
    .then((end) => {
      if (end === "ended") {
        state.deps.writeLine(controlOk(requestId));
      } else {
        state.deps.writeLine(controlError(requestId, `stop_task: ${NOT_STOPPED[end]}`));
      }
    })
    .catch((error: unknown) => {
      state.deps.writeLine(controlError(requestId, `stop_task: ${describeError(error)}`));
    })
    // A restart may have waited for the stop to be over (`codex-restart.service.ts`).
    .finally(() => state.wake());
  return true;
}

export {
  endCommand,
  endCommandAlone,
  isStoppingCommand,
  NOT_STOPPED,
  noteAgentTask,
  noteAgentTurn,
  noteCommandStarted,
  releaseCommands,
  runningWorkOf,
  stopCommand,
};
