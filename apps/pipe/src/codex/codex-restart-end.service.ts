import { warningFrame } from "../acp/acp-notifications.policy.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
import { withdrawAsks } from "./codex-asks.service.ts";
import { endCommandAlone, NOT_STOPPED } from "./codex-background.service.ts";
import { giveUpMcpCalls } from "./codex-events.service.ts";
import { stopAgents } from "./codex-interrupt.service.ts";
import { forgetRestartQuestion } from "./codex-restart.service.ts";
import type { CodexCommand } from "./codex-running.types.ts";

/*
 * Ending the running Codex for a restart (`codex-restart.service.ts`), with all it runs, in rounds. Each round stops the
 * subagents that work, since each could start another command, and Codex answers for one once its turn is over; then it
 * ends the commands. One that started meanwhile takes another round. The rounds are over once every command Codex holds
 * was asked to end, and after `END_ROUNDS` for a Codex that goes on starting them. A command that may outlive its Codex
 * is told to the person.
 */

const END_ROUNDS = 5;
const NOT_ASKED = "it started as Codex was being closed, and was not ended";

/** Tells the person that `command` may go on without Codex: in its task's row, or in a notice when it has none. */
function tellLeftBehind(state: CodexState, live: LiveCodex, command: CodexCommand, why: string): void {
  if (command.task !== undefined) {
    live.drawer.completeExternalTask(command.task, { status: "unreported", summary: why });
    return;
  }
  const warning = `Codex was restarted, and a command it ran may still be running (${command.command}): ${why}.`;
  state.deps.writeLine(warningFrame(live.sessionId, state.deps.uuid(), warning));
}

async function endForRestart(
  state: CodexState,
  live: LiveCodex,
  id: string,
  command: CodexCommand,
): Promise<void> {
  const end = await endCommandAlone(live, id, command);
  if (end === "ended" || !(live.commands.has(id) || command.task === undefined)) {
    return;
  }
  // Codex would still say how it ended, but is closed before it can.
  if (command.task !== undefined || end !== "refused") {
    tellLeftBehind(state, live, command, NOT_STOPPED[end]);
  }
}

async function endRunningWork(
  state: CodexState,
  live: LiveCodex,
  done: { readonly asked: ReadonlySet<CodexCommand>; readonly rounds: number },
): Promise<void> {
  await stopAgents(state, live);
  const left = [...live.commands].filter(([, command]) => !done.asked.has(command));
  if (left.length === 0) {
    return;
  }
  if (done.rounds === END_ROUNDS) {
    for (const [, command] of left) {
      tellLeftBehind(state, live, command, NOT_ASKED);
    }
    return;
  }
  await Promise.all(left.map(([id, command]) => endForRestart(state, live, id, command)));
  const asked = new Set([...done.asked, ...left.map(([, command]) => command)]);
  await endRunningWork(state, live, { asked, rounds: done.rounds + 1 });
}

/** Ends the running Codex so that its thread can be opened in a new one, and waits until it is gone. */
async function endCodexToRestart(state: CodexState, live: LiveCodex): Promise<void> {
  forgetRestartQuestion(state);
  await endRunningWork(state, live, { asked: new Set(), rounds: 0 });
  await live.drawer.flushTranscript();
  // Codex takes no answer once it is let go, so what it still asks is closed with it.
  withdrawAsks(state);
  giveUpMcpCalls(state);
  live.drawer.close();
  state.live = undefined;
  live.connection.close();
  await live.connection.exited;
}

export { endCodexToRestart };
