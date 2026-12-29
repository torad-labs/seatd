import { describeError } from "./acp-error.policy.ts";
import type { HookCommand, HookRunOutcome, SettingsHooks } from "./acp-hook-edge.types.ts";
import { type HookDecision, hookDecisionOf } from "./acp-hook-output.policy.ts";
import type { HookSessionState } from "./acp-hooks.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { timerOf, waitOnTimer } from "./acp-timer.service.ts";

/*
 * How the hooks of one event run, as Claude Code runs them: every matching command at once, a repeated command once;
 * an `async: true` command in the background, whose output decides nothing and which nothing waits for but the
 * session's end. Shutdown gives the hooks still running, then SessionEnd's, one budget in all: SessionEnd's largest
 * own `timeout` (at least 1.5 s, at most 60 s), or `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`, up to an hour, when set
 * higher. When it is spent, every hook still running is killed and none starts.
 */

const BLOCKING_EXIT = 2;
const SESSION_END_FLOOR_MS = 1500;
const SESSION_END_CEILING_MS = 60_000;
const SESSION_END_OVERRIDE_CEILING_MS = 3_600_000;
const PASSED_OVER: HookDecision = { isBlocking: false, reason: undefined, context: undefined };

function createHookSessionState(): HookSessionState {
  return {
    hasStarted: false,
    started: Promise.withResolvers<void>(),
    submitting: Promise.resolve(),
    admitting: Promise.resolve(),
    observed: Promise.resolve(),
    pendingContext: undefined,
    admissions: new WeakMap(),
    openTools: new Map(),
    lastAssistantText: "",
    backgroundRuns: new Set(),
    ending: new AbortController(),
  };
}

/** The session's hooks and their state, when it runs any. */
function hooksOf(
  state: AcpSessionState,
): { readonly hooks: SettingsHooks; readonly session: HookSessionState } | undefined {
  const { hooks } = state.deps;
  if (hooks === undefined) {
    return undefined;
  }
  return { hooks, session: state.hookState };
}

function hookEndOf(outcome: HookRunOutcome): string {
  if (outcome.isTimedOut) {
    return "timed out";
  }
  if (outcome.exitCode === undefined) {
    return "did not start";
  }
  return `exit ${outcome.exitCode}`;
}

async function runOne(
  state: AcpSessionState,
  run: {
    readonly command: HookCommand;
    readonly stdin: string;
    readonly env: Readonly<Record<string, string>>;
    /** Aborted once what the hook is told of is over: it is told to stop, and one not yet started does not start. */
    readonly until?: AbortSignal | undefined;
  },
): Promise<HookRunOutcome | undefined> {
  const { hooks } = state.deps;
  const { ending } = state.hookState;
  if (hooks === undefined || ending.signal.aborted || run.until?.aborted === true) {
    return undefined;
  }
  const { command, until } = run;
  const outcome = await hooks.runner.run({
    ...command,
    stdin: run.stdin,
    env: run.env,
    signal: ending.signal,
    until,
  });
  if (outcome.exitCode !== 0 && outcome.exitCode !== BLOCKING_EXIT) {
    // The command is the user's own text and may carry a token, so only how it ended is logged.
    state.deps.log(`seatd-pipe: a settings hook ended without effect (${hookEndOf(outcome)})`);
  }
  return outcome;
}

/** Starts an `async` command in the background; only the session's end waits for it. */
function runInBackground(state: AcpSessionState, run: Parameters<typeof runOne>[1]): void {
  const { backgroundRuns } = state.hookState;
  const running = runOne(state, run).then(
    () => undefined,
    (error: unknown): void => {
      state.deps.log(`seatd-pipe: background settings hook failed: ${describeError(error)}`);
    },
  );
  backgroundRuns.add(running);
  void running
    .finally(() => backgroundRuns.delete(running))
    .catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: background settings hook cleanup failed: ${describeError(error)}`);
    });
}

/** Runs `commands` at once, a repeated command once, `async` ones in the background; each awaited one's decision. */
async function runCommands(
  state: AcpSessionState,
  run: {
    readonly commands: readonly HookCommand[];
    readonly stdin: string;
    readonly env: Readonly<Record<string, string>>;
    readonly isContextEvent: boolean;
    /** For the `async` commands, which hold on: aborted once what they are told of is over (`runOne`). */
    readonly until?: AbortSignal | undefined;
  },
): Promise<readonly HookDecision[]> {
  const unique = [...new Map(run.commands.map((command) => [command.command, command])).values()];
  const awaited: Promise<HookDecision>[] = [];
  for (const command of unique) {
    const one = { command, stdin: run.stdin, env: run.env };
    if (command.isAsync) {
      runInBackground(state, { ...one, until: run.until });
    } else {
      awaited.push(runOne(state, one).then((outcome) => decisionOf(outcome, run.isContextEvent)));
    }
  }
  return await Promise.all(awaited);
}

function decisionOf(outcome: HookRunOutcome | undefined, isContextEvent: boolean): HookDecision {
  if (outcome === undefined) {
    return PASSED_OVER;
  }
  return hookDecisionOf(outcome, isContextEvent);
}

/** How long shutdown gives the hooks still running and SessionEnd's, all together. */
function sessionEndBudgetMs(hooks: SettingsHooks): number {
  let ownLongest = 0;
  for (const group of hooks.table.SessionEnd ?? []) {
    for (const command of group.commands) {
      if (command.hasOwnTimeout) {
        ownLongest = Math.max(ownLongest, command.timeoutMs);
      }
    }
  }
  const budget = Math.max(SESSION_END_FLOOR_MS, Math.min(ownLongest, SESSION_END_CEILING_MS));
  const override = Math.min(hooks.sessionEndOverrideMs ?? 0, SESSION_END_OVERRIDE_CEILING_MS);
  return Math.max(budget, override);
}

/** Waits for `running` within the session's end budget, then kills whatever hook still runs and starts no more. */
async function settleWithinBudget(state: AcpSessionState, running: Promise<unknown>): Promise<void> {
  const found = hooksOf(state);
  if (found === undefined) {
    return;
  }
  const budget = waitOnTimer(timerOf(state.deps), sessionEndBudgetMs(found.hooks));
  await Promise.race([
    running.then(
      () => undefined,
      (error: unknown): void => {
        state.deps.log(`seatd-pipe: settings hook failed during shutdown: ${describeError(error)}`);
      },
    ),
    budget.done,
  ]);
  budget.cancel();
  found.session.ending.abort();
}

export { createHookSessionState, hooksOf, runCommands, settleWithinBudget };
