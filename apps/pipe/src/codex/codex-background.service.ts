import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { arrayField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexLineState, CodexState, LiveCodex } from "./codex.types.ts";
import { nameCommandOutput } from "./codex-command-output.service.ts";
import type { LiveLine } from "./codex-live-line.service.ts";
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
 * A command being stopped ends for Desktop only as what was seen of its processes says: Codex reports it failed as soon
 * as it has killed the process it started, which may be the sandbox's wrapper alone (`codex-terminal-stop.adapter.ts`).
 *
 * A subagent is a thread of its own, whose items and turns come on the same connection as the session's. It works
 * while a turn of its own runs, which Codex completes whatever ends it, and the step that gave it work names it.
 */

const NOT_STOPPED: Readonly<Record<Exclude<TerminalEnd, "ended">, string>> = {
  refused: "Codex says the command is no longer running",
  running: "the command was ended by force and is still running",
  unseen: "the command was asked to end, and its processes could not be seen to be gone",
};

const TASK_LIMIT = 120;

/** Notes the command whose step `id` Codex started. False when it has no terminal to stop it by. */
function noteCommandStarted({ live, params, agent }: LiveLine, id: string): boolean {
  const step = recordField(params, "item");
  const terminal = stringField(step, "processId");
  if (terminal === undefined) {
    return false;
  }
  live.commands.set(id, {
    threadId: agent ?? live.threadId,
    turnId: stringField(params, "turnId"),
    terminal,
    command: stringField(step, "command") ?? "",
    task: undefined,
    stopping: undefined,
    end: undefined,
  });
  return true;
}

function agentOf(live: LiveCodex, threadId: string): CodexAgent {
  const agent = live.agents.get(threadId) ?? {
    task: undefined,
    turn: undefined,
    isStarting: undefined,
    stopping: undefined,
  };
  live.agents.set(threadId, agent);
  return agent;
}

/**
 * Notes what a finished step did with a subagent: gave it something to do, by its prompt or, where Codex gives none, the
 * subagent's name; spawned it, and it works from then on, since its first turn can start after the step ends, and can
 * also be over by then; or ended it, and a first turn not started never will. A step that failed did neither. True when
 * a subagent was ended.
 */
function noteAgentStep(live: LiveCodex, step: JsonRecord, isError: boolean): boolean {
  const task = stringField(step, "prompt") ?? stringField(step, "agentPath");
  const { tool, kind } = step;
  const isSpawned = !isError && (tool === "spawnAgent" || kind === "started");
  const isEnded = !isError && (tool === "closeAgent" || kind === "interrupted" || kind === "completed");
  for (const threadId of [...arrayField(step, "receiverThreadIds"), step.agentThreadId]) {
    if (typeof threadId === "string") {
      const agent = agentOf(live, threadId);
      agent.task = task?.replace(/\s+/gu, " ").trim() ?? agent.task;
      if (isEnded) {
        agent.isStarting = false;
      } else if (isSpawned) {
        agent.isStarting ??= true;
      }
    }
  }
  return isEnded;
}

/** Notes the `turn` the subagent `threadId` started, or that its turn is over. */
function noteAgentTurn(live: LiveCodex, threadId: string, turn: StartedTurn | undefined): void {
  const agent = agentOf(live, threadId);
  agent.turn = turn;
  agent.isStarting = false;
}

/**
 * What ending Codex would end, each by an id of its own and as the person is told it: the turns subagents work in or
 * are about to start, and the commands Codex has not said are over, those of such a turn left out as part of its work. A
 * subagent given more to do works in another turn, which is other work.
 */
function runningWorkOf(live: LiveCodex): ReadonlyMap<string, string> {
  const turns = new Map<string, string>();
  for (const [threadId, { turn, isStarting, task }] of live.agents) {
    if (turn !== undefined) {
      turns.set(`${threadId}/${turn.id}`, agentShownAs(task));
    } else if (isStarting === true) {
      turns.set(`${threadId}/first`, agentShownAs(task));
    }
  }
  const commands = [...live.commands].filter(
    ([, { threadId, turnId, end }]) => end === undefined && !turns.has(`${threadId}/${turnId}`),
  );
  return new Map([...commands.map(([id, { command }]): [string, string] => [id, command]), ...turns]);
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

/**
 * The turn is over: each command it leaves running becomes a task, and so does one whose stop is still being seen
 * through. Called while the turn can still be drawn in.
 */
function releaseCommands(state: CodexLineState, live: LiveCodex): void {
  for (const [id, command] of live.commands) {
    if (command.task === undefined) {
      command.task = `${command.threadId}/task-${command.terminal}`;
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
 * Codex says a command ended. True when its row's end is told here: a task's, and that of a command being stopped, which
 * is kept until the stop is over. The call of one stopped in its turn has the result Codex gives it at once.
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
  if (command.stopping !== undefined) {
    if (command.task === undefined) {
      live.drawer.completeSyntheticToolUse(id, end.text, { isError: end.isError });
    }
    return true;
  }
  live.commands.delete(id);
  if (command.task === undefined) {
    return false;
  }
  live.drawer.completeExternalTask(command.task, command.end);
  return true;
}

/** Ends the command in its terminal, and its row by what was seen of it. */
async function endTerminalOf(live: LiveCodex, id: string, command: CodexCommand): Promise<TerminalEnd> {
  const { connection, drawer } = live;
  const { threadId, terminal: processId } = command;
  const terminate = async (): Promise<boolean | undefined> => {
    const answer = await connection.request("thread/backgroundTerminals/terminate", { threadId, processId });
    if (answer.kind === "ended") {
      return undefined;
    }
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
    if (command.end !== undefined) {
      drawer.completeExternalTask(command.task ?? id, command.end);
    }
    throw error;
  } finally {
    command.stopping = undefined;
    if (command.end !== undefined) {
      live.commands.delete(id);
    }
  }
  // The turn may have ended meanwhile, and left the command as a task.
  const row = command.task ?? id;
  if (end === "ended") {
    drawer.endStoppedTask(row);
    return end;
  }
  if (command.end !== undefined) {
    if (end === "refused") {
      // It ended by itself as it was being stopped, and Codex has said how.
      drawer.completeExternalTask(row, command.end);
    } else {
      // Codex has let the command go and will say nothing more of it, so how it ended is nobody's to say.
      drawer.completeExternalTask(row, { status: "unreported", summary: NOT_STOPPED[end] });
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
  noteAgentStep,
  noteAgentTurn,
  noteCommandStarted,
  releaseCommands,
  runningWorkOf,
  stopCommand,
};
