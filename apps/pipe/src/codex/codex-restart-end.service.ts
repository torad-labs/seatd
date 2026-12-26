import { warningFrame } from "../acp/acp-notifications.policy.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
import { endCommandAlone, NOT_STOPPED, runningWorkOf } from "./codex-background.service.ts";
import { endWithCodex } from "./codex-events.service.ts";
import { stopAgents } from "./codex-interrupt.service.ts";
import { forgetRestartQuestion } from "./codex-restart.service.ts";
import type { CodexCommand, TerminalEnd } from "./codex-running.types.ts";

/*
 * Ending the running Codex for a restart (`codex-restart.service.ts`), with the work the person agreed to end. The
 * subagents that work are stopped first, since each could start another command, and Codex answers for one once its
 * turn is over; then the commands are ended. Each wait leaves time for a subagent to be given more to do, which nobody
 * agreed to end: Codex then stays, and the person is asked again. So what runs is looked at after every wait, the last
 * time in the step that closes Codex. Someone who chose to end everything agreed to that too, so what started meanwhile
 * takes another round, up to `END_ROUNDS` for a Codex that never stops starting more. A command that may outlive its
 * Codex is told to the person.
 */

const END_ROUNDS = 5;
const NOT_ASKED = "it started as Codex was being closed, and was not ended";

/** Whether all that `live` runs is as `named` says, or a command of a subagent's turn it names, which is stopped first. */
function isOnlyNamed(live: LiveCodex, named: ReadonlyMap<string, string>): boolean {
  return [...runningWorkOf(live)].every(([work, shownAs]) => {
    const command = live.commands.get(work);
    return (
      named.get(work) === shownAs ||
      (command !== undefined && named.has(`${command.threadId}/${command.turnId}`))
    );
  });
}

function warnLeftBehind(state: CodexState, live: LiveCodex, { command }: CodexCommand, why: string): void {
  const warning = `A command Codex ran may still be running (${command}): ${why}.`;
  state.deps.writeLine(warningFrame(live.sessionId, state.deps.uuid(), warning));
}

/** Ends the command of step `id`. One with no row of its own is told of in a notice when it may go on. */
async function endForRestart(
  state: CodexState,
  live: LiveCodex,
  [id, command]: readonly [string, CodexCommand],
): Promise<readonly [CodexCommand, TerminalEnd]> {
  const end = await endCommandAlone(live, id, command);
  if (command.task === undefined && (end === "running" || end === "unseen")) {
    warnLeftBehind(state, live, command, NOT_STOPPED[end]);
  }
  return [command, end];
}

/** Tells the person of what Codex holds as it is closed, and can say no more of: `ends` is what became of each asked to end. */
function tellLeftBehind(
  state: CodexState,
  live: LiveCodex,
  ends: ReadonlyMap<CodexCommand, TerminalEnd>,
): void {
  for (const command of live.commands.values()) {
    const end = ends.get(command);
    if (end === undefined) {
      warnLeftBehind(state, live, command, NOT_ASKED);
    } else if (end !== "ended" && command.task !== undefined) {
      live.drawer.completeExternalTask(command.task, { status: "unreported", summary: NOT_STOPPED[end] });
    }
  }
}

/** Whether something runs that was not asked to end: a command, or a subagent that could start one. */
function isMoreToEnd(live: LiveCodex, ends: ReadonlyMap<CodexCommand, TerminalEnd>): boolean {
  return (
    [...live.agents.values()].some(({ turn }) => turn !== undefined) ||
    [...live.commands.values()].some((command) => !ends.has(command))
  );
}

/** Ends what `live` runs, and says what became of each command; nothing once `isKept` says that Codex stays. */
async function endWork(
  state: CodexState,
  live: LiveCodex,
  {
    isKept,
    ends,
    rounds,
  }: {
    isKept(): boolean;
    readonly ends: ReadonlyMap<CodexCommand, TerminalEnd>;
    readonly rounds: number;
  },
): Promise<ReadonlyMap<CodexCommand, TerminalEnd> | undefined> {
  await stopAgents(state, live);
  if (isKept()) {
    return undefined;
  }
  const left = [...live.commands].filter(([, command]) => !ends.has(command));
  const now = await Promise.all(left.map((one) => endForRestart(state, live, one)));
  if (isKept()) {
    return undefined;
  }
  const all = new Map([...ends, ...now]);
  if (rounds === 1 || state.live !== live || !isMoreToEnd(live, all)) {
    return all;
  }
  return await endWork(state, live, { isKept, ends: all, rounds: rounds - 1 });
}

/**
 * Ends the running Codex so that its thread can be opened in a new one, and waits until it is gone and all is recorded.
 * It is left as the session's Codex when it runs work the person did not agree to end.
 */
async function endCodexToRestart(state: CodexState, live: LiveCodex): Promise<void> {
  const { answer, named = new Map<string, string>() } = state.restartChoice ?? {};
  forgetRestartQuestion(state);
  const ends = await endWork(state, live, {
    isKept: () => answer !== "everything" && state.live === live && !isOnlyNamed(live, named),
    ends: new Map(),
    rounds: END_ROUNDS,
  });
  if (ends === undefined) {
    return;
  }
  tellLeftBehind(state, live, ends);
  endWithCodex(state, live);
  state.live = undefined;
  live.connection.close();
  await live.connection.exited;
  await live.drawer.flushTranscript();
}

export { endCodexToRestart };
