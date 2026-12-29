import { describeError } from "./acp-error.policy.ts";
import type { HookCommand, HookEvent, SettingsHooks } from "./acp-hook-edge.types.ts";
import { joinedContextOf } from "./acp-hook-output.policy.ts";
import { type HookPayloadBase, sessionEndPayload, sessionStartPayload } from "./acp-hook-payload.policy.ts";
import { hooksOf, runCommands, settleWithinBudget } from "./acp-hook-runs.service.ts";
import { commandsFor } from "./acp-hook-settings.policy.ts";
import type { HookSessionState } from "./acp-hooks.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Claude Code's settings hooks around an `agy` session, as `seatd-pipe --agy` maps them. SessionStart runs once,
 * before `agy` starts, with a fresh owner-only `CLAUDE_ENV_FILE`: what its hooks export there is kept as the session's
 * `hookEnv` and goes into `agy`'s environment (and every later hook's), stripped of the translator's credentials and of
 * the seats' denylist, so Splice's `splice peer attach --hook` can name the peer `agy` sends as. Its `session_id` is the
 * one the session keeps, as Claude Code gives its own. The observing hooks (each tool call's, each Stop's,
 * `acp-hook-tools.service.ts`) run one event after another and never hold up a turn. SessionEnd runs at close, after
 * them, all within one budget (`acp-hook-runs.service.ts`). UserPromptSubmit is `acp-hook-admission.service.ts`.
 */

/** The session these hooks are about: the one the bridge runs, or the one it was started as. */
function payloadBaseOf(state: AcpSessionState, hooks: SettingsHooks): HookPayloadBase {
  const sessionId = state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  return {
    sessionId,
    cwd: state.cwd,
    permissionMode: state.permissionMode,
    transcriptPath: hooks.transcriptPathOf?.(sessionId),
  };
}

/** What every hook is given in its environment: the project folder, whose hooks run, and SessionStart's exports. */
function hookEnvOf(state: AcpSessionState): Readonly<Record<string, string>> {
  return { ...state.hookEnv, ...Object.fromEntries([["CLAUDE_PROJECT_DIR", state.deps.cwd]]) };
}

const inFlightStarts = new WeakMap<HookSessionState, Promise<void>>();

/**
 * Runs SessionStart's hooks once, before `agy` first starts, keeping what they export as the session's `hookEnv`. A
 * second caller waits for the run already under way.
 */
async function runSessionStart(state: AcpSessionState): Promise<void> {
  const found = hooksOf(state);
  if (found === undefined) {
    return;
  }
  const { hooks, session } = found;
  if (session.hasStarted) {
    await session.started.promise;
    return;
  }
  const active = inFlightStarts.get(session);
  if (active !== undefined) {
    await active;
    return;
  }
  const run = (async (): Promise<void> => {
    try {
      let source: "startup" | "resume" = "startup";
      if (state.deps.launch.resume !== undefined) {
        source = "resume";
      }
      const commands = commandsFor(hooks.table, { event: "SessionStart", subject: source });
      if (commands.length === 0) {
        session.hasStarted = true;
        return;
      }
      await startWithEnvFile(state, { hooks, session, commands, source });
    } catch (error: unknown) {
      state.deps.log(`seatd-pipe: SessionStart hook failed: ${describeError(error)}`);
    } finally {
      inFlightStarts.delete(session);
      if (session.hasStarted) {
        session.started.resolve();
      }
    }
  })();
  inFlightStarts.set(session, run);
  await run;
}

/** Runs SessionStart's commands with a fresh `CLAUDE_ENV_FILE`, keeping their exports and what they gave the model. */
async function startWithEnvFile(
  state: AcpSessionState,
  options: {
    readonly hooks: SettingsHooks;
    readonly session: HookSessionState;
    readonly commands: readonly HookCommand[];
    readonly source: "startup" | "resume";
  },
): Promise<void> {
  const envFile = await options.hooks.runner.openEnvFile();
  let env = hookEnvOf(state);
  if (envFile !== undefined) {
    env = { ...env, ...Object.fromEntries([["CLAUDE_ENV_FILE", envFile.path]]) };
  }
  try {
    const stdin = sessionStartPayload(payloadBaseOf(state, options.hooks), options.source);
    options.session.hasStarted = true;
    const decisions = await runCommands(state, {
      commands: options.commands,
      stdin,
      env,
      isContextEvent: true,
    });
    options.session.pendingContext = joinedContextOf(decisions);
    state.hookEnv = { ...state.hookEnv, ...(await envFile?.exports()) };
  } finally {
    await envFile?.remove();
  }
}

/**
 * Queues one event's hooks after the session's earlier ones; nothing waits for them but SessionEnd. With `until`, its
 * `async` hooks are told to stop once that is aborted.
 */
function observe(
  state: AcpSessionState,
  event: HookEvent,
  run: { readonly subject?: string; readonly stdin: string; readonly until?: AbortSignal | undefined },
): void {
  const found = hooksOf(state);
  if (found === undefined) {
    return;
  }
  const commands = commandsFor(found.hooks.table, { event, subject: run.subject });
  if (commands.length === 0) {
    return;
  }
  const env = hookEnvOf(state);
  // One event's failure never stops the hooks after it, SessionEnd's among them.
  found.session.observed = found.session.observed
    .then(async () => {
      await runCommands(state, { commands, stdin: run.stdin, env, isContextEvent: false, until: run.until });
    })
    .catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: ${event} hook failed: ${describeError(error)}`);
    });
}

/** Once no hook of the session still runs: an `async` one an observation starts while this waits is waited for too. */
async function hooksSettled(session: HookSessionState): Promise<void> {
  const { observed } = session;
  await Promise.all([observed, ...session.backgroundRuns]);
  if (session.observed !== observed || session.backgroundRuns.size > 0) {
    await hooksSettled(session);
  }
}

/**
 * SessionEnd at close, once the session's earlier hooks finished, for a session whose SessionStart ran; it and the
 * hooks still running (`async` ones included, SessionEnd's own among them) share one budget, past which they are
 * killed.
 */
async function runSessionEnd(state: AcpSessionState): Promise<void> {
  const found = hooksOf(state);
  if (found === undefined) {
    return;
  }
  const { session } = found;
  const ending = (async (): Promise<void> => {
    if (session.hasStarted) {
      await session.started.promise;
      observe(state, "SessionEnd", { stdin: sessionEndPayload(payloadBaseOf(state, found.hooks)) });
    }
    await hooksSettled(session);
  })();
  await settleWithinBudget(state, ending);
}

export { hookEnvOf, observe, payloadBaseOf, runSessionEnd, runSessionStart };
