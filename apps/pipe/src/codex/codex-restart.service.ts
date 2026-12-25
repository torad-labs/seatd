import type { JsonRecord } from "../acp/acp.types.ts";
import {
  canUseToolRequest,
  controlCancelRequest,
  controlError,
  controlOk,
} from "../acp/acp-control-frames.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexAsked, CodexCommand, CodexState, LiveCodex } from "./codex.types.ts";
import { endLeftCommand } from "./codex-background.service.ts";
import { settlePendingMcp } from "./codex-events.service.ts";
import { isMcpChangeOwed } from "./codex-mcp-servers.policy.ts";

/*
 * Restarting Codex for a change it takes only as it starts, which is its MCP servers: the running Codex is ended and
 * the same thread is opened in a new one (`ensureLiveCodex`), never while a turn runs. Codex lets only one process
 * have a thread, so the new one is opened once the old one is gone, and a command the old one still runs would end
 * with it. So with such a command running the change waits for it to end, and the person is asked once whether to end
 * it and restart now. What the session holds meanwhile says so: the server is `pending` in Connectors.
 */

const RESTART_NOW = "Restart now";

function questionOf(live: LiveCodex): string {
  const running = [...live.commands.values()].map(({ command }) => command).join(", ");
  return `Codex has to restart to change its connectors, which ends what it still runs: ${running}. Restart it now?`;
}

/** Whether Codex can be restarted, once no turn runs, for a change it is owed. */
function isRestartDue(state: CodexState): boolean {
  const { live } = state;
  if (!isMcpChangeOwed(state)) {
    return false;
  }
  if (live === undefined) {
    return true;
  }
  return live.stopping.size === 0 && (live.commands.size === 0 || state.restartChoice === "restart");
}

/**
 * Answers a change made to what Codex is started with: once Codex has restarted with it, when it can restart now;
 * else at once, since the change is held for when Codex can.
 */
function answerOnceRestarted(state: CodexState, { requestId }: CodexAsked, answer: JsonRecord = {}): void {
  if (state.inFlight === undefined && isRestartDue(state)) {
    state.restartWaiters.push({ requestId, answer });
    return;
  }
  state.deps.writeLine(controlOk(requestId, answer));
}

/** Answers every change that waited for a restart, by whether a Codex could be opened. */
function answerRestartWaiters(state: CodexState): void {
  for (const { requestId, answer } of state.restartWaiters.splice(0)) {
    if (state.live === undefined && state.unusableReason !== undefined) {
      state.deps.writeLine(controlError(requestId, state.unusableReason));
    } else {
      state.deps.writeLine(controlOk(requestId, answer));
    }
  }
}

function withdrawRestartQuestion(state: CodexState): void {
  if (state.restartQuestion !== undefined) {
    state.deps.writeLine(controlCancelRequest(state.restartQuestion));
  }
  state.restartQuestion = undefined;
  state.restartChoice = undefined;
}

/** Asks whether to end what Codex runs and restart it, once for a change; the question goes when nothing is left to ask. */
function askToRestart(state: CodexState): void {
  const { live } = state;
  if (live === undefined || live.commands.size === 0 || !isMcpChangeOwed(state)) {
    withdrawRestartQuestion(state);
    return;
  }
  if (state.restartQuestion !== undefined || state.restartChoice !== undefined) {
    return;
  }
  const requestId = state.deps.uuid();
  state.restartQuestion = requestId;
  const options = [
    { label: "Wait", description: "Codex restarts by itself once what it runs has ended." },
    { label: RESTART_NOW, description: "What Codex runs is ended, and the change is made now." },
  ];
  const question = { question: questionOf(live), header: "Restart", options, multiSelect: false };
  const card = {
    name: "AskUserQuestion",
    input: { questions: [question] },
    title: "AskUserQuestion",
    trackedTask: undefined,
  };
  state.deps.writeLine(canUseToolRequest(requestId, { toolUseId: `restart_${requestId}`, card }));
}

/** Takes Desktop's answer to the open question. Only "Restart now" ends anything: any other answer leaves Codex be. */
function settleRestartQuestion(state: CodexState, response: JsonRecord): void {
  const answers = recordField(recordField(recordField(response, "response"), "updatedInput"), "answers");
  state.restartQuestion = undefined;
  state.restartChoice = "wait";
  if (Object.keys(answers ?? {}).some((question) => stringField(answers, question) === RESTART_NOW)) {
    state.restartChoice = "restart";
  }
  state.wake();
}

async function endForRestart(live: LiveCodex, command: CodexCommand): Promise<void> {
  if (command.task === undefined) {
    return;
  }
  await endLeftCommand(live, command, command.task);
  if ([...live.commands.values()].includes(command)) {
    const summary = "Codex was restarted while the command ran, and it could not be seen to end";
    live.drawer.completeExternalTask(command.task, { status: "unreported", summary });
  }
}

/** Ends the running Codex so that its thread can be opened in a new one, and waits until it is gone. */
async function endCodexToRestart(state: CodexState, live: LiveCodex): Promise<void> {
  withdrawRestartQuestion(state);
  await Promise.all([...live.commands.values()].map((command) => endForRestart(live, command)));
  settlePendingMcp(state);
  await live.drawer.flushTranscript();
  live.drawer.close();
  state.live = undefined;
  live.connection.close();
  await live.connection.exited;
}

export {
  answerOnceRestarted,
  answerRestartWaiters,
  askToRestart,
  endCodexToRestart,
  isRestartDue,
  settleRestartQuestion,
};
