import type { ExactProcess, PidOnly, Presence } from "@seatd/host/process-signals.port";
import type { EscapeEnv } from "./pipe-escape.policy.ts";
import { escapeEnvOf } from "./pipe-escape.policy.ts";
import { type HandoffClaim, handoffFileOf, readyFileOf } from "./pipe-escape-handoff.policy.ts";

const TERMINATE_SIGNAL = "SIGTERM";
const KILL_SIGNAL = "SIGKILL";
const FAILED_EXIT = 1;
/** Ticks (25 ms each in the adapter -> 5 s) to wait after SIGTERM before escalating to SIGKILL. */
const TERM_ESCALATE_TICKS = 200;
/** Ticks (25 ms each -> 5 s) to wait after SIGKILL before giving up so a wedged process cannot hang forever. */
const KILL_GIVE_UP_TICKS = 200;

/**
 * The escaped run's own process, as its ready file names it: its pid and the start of its life, so a stop never
 * reaches a process the pid was given after the run ended, or its pid alone from a file that carried no start.
 */
type EscapedRun = ExactProcess | PidOnly;

/** How the `systemd-run` process itself ended: its exit code, and the signal that ended it, when one did. */
interface EscapeSpawnEnd {
  readonly exitCode: number;
  readonly signal?: string;
}

interface EscapeWatchDeps {
  readonly env: EscapeEnv;
  err(line: string): void;
  /** Runs on the launcher's own three streams. Abort ends only the runner, not the service. */
  spawnEscape(
    argv: readonly string[],
    env: Readonly<Record<string, string>>,
    options: { readonly abort: AbortSignal },
  ): Promise<EscapeSpawnEnd>;
  /** Holds launcher stops until exit, or releases them to the in-place run if the launcher won the claim. */
  onSignal(forward: (signal: string) => void): () => void;
  /** Sends `signal` to that very run, best effort; a run named by its pid alone is sent nothing. */
  signalRun(run: EscapedRun, signal: string): void;
  /** Whether that very run is still there; `unknown` when the host does not say. */
  presenceOf(run: EscapedRun): Presence;
  signalExit(signal: string): number;
  claimHandoff(path: string): HandoffClaim;
  readyRun(path: string): EscapedRun | undefined;
  removeHandoffDir(dir: string): void;
  waitTick(): Promise<void>;
  guardStops(): void;
}

/**
 * The launcher needs to know who owns the launch only at a stop or the runner's end. A ready file is
 * not a claim: if the launcher can still unlink the ticket, only it can launch. If the child unlinked
 * first, its pid is already published. Any other failure is not proof that either side won.
 */
function claimLaunch(deps: EscapeWatchDeps, dir: string): EscapedRun | "launcher" | "unknown" {
  const claim = deps.claimHandoff(handoffFileOf(dir));
  if (claim === "claimed") {
    return "launcher";
  }
  if (claim === "absent") {
    return deps.readyRun(readyFileOf(dir)) ?? "unknown";
  }
  return "unknown";
}

interface EscapeLaunch {
  readonly argv: readonly string[];
  readonly dir: string;
}

interface StopWatch {
  signalled?: EscapedRun;
  isFinished: boolean;
}

/** Claims synchronously on the first stop, so signals cannot be lost while waiting for the runner. */
function forwardStop(
  deps: EscapeWatchDeps,
  watch: StopWatch,
  dir: string,
  signal: string,
): number | undefined {
  if (watch.signalled === undefined) {
    const owner = claimLaunch(deps, dir);
    if (typeof owner === "string") {
      return deps.signalExit(signal);
    }
    watch.signalled = owner;
  }
  deps.signalRun(watch.signalled, signal);
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function warnFallback(
  deps: EscapeWatchDeps,
  outcome: { readonly end: EscapeSpawnEnd | undefined; readonly spawnError: string | undefined },
): void {
  let reason = "systemd-run could not be started";
  if (outcome.end !== undefined) {
    reason = `systemd-run did not start the launch (exit ${outcome.end.exitCode})`;
  } else if (outcome.spawnError !== undefined) {
    reason = `systemd-run could not be started (${outcome.spawnError})`;
  }
  deps.err(`seatd-pipe: ${reason}; the program runs in place with the no-new-privileges bit set`);
}

/**
 * Waits for the run to be gone, escalating to SIGKILL while it is seen alive. While the host does not say, nothing is
 * signalled and the wait goes on, to the same bound.
 */
function waitRunGone(deps: EscapeWatchDeps, run: EscapedRun): Promise<void> {
  if (deps.presenceOf(run) === "gone") {
    return Promise.resolve();
  }
  const gone = Promise.withResolvers<void>();
  let ticks = 0;
  let hasEscalated = false;
  let ending = `may still run: the host cannot tell, so ${KILL_SIGNAL} was not sent`;
  const poll = (): void => {
    const presence = deps.presenceOf(run);
    if (presence === "gone") {
      gone.resolve();
      return;
    }
    ticks += 1;
    if (!hasEscalated && ticks >= TERM_ESCALATE_TICKS) {
      hasEscalated = true;
      ticks = 0;
      if (presence === "alive") {
        deps.signalRun(run, KILL_SIGNAL);
        ending = `did not exit after ${KILL_SIGNAL}`;
      }
    } else if (hasEscalated && ticks >= KILL_GIVE_UP_TICKS) {
      deps.err(`seatd-pipe: escaped process ${run.pid} ${ending}; continuing`);
      gone.resolve();
      return;
    }
    void deps.waitTick().then(poll, (error: unknown) => gone.reject(error));
  };
  void deps.waitTick().then(poll, (error: unknown) => gone.reject(error));
  return gone.promise;
}

async function finishRunner(
  deps: EscapeWatchDeps,
  input: {
    readonly owner: EscapedRun | "unknown";
    readonly watch: StopWatch;
    readonly end: EscapeSpawnEnd | undefined;
  },
): Promise<number> {
  const { owner, watch, end } = input;
  if (owner === "unknown") {
    deps.err("seatd-pipe: the escape could not settle the launch's hand-off");
    return FAILED_EXIT;
  }
  const run = owner;
  // A surviving service still holds the caller's streams. Stop it only if no stop went there already, and only
  // while it is seen to be that very run: one the host cannot answer for is sent nothing, and waited for.
  const presence = deps.presenceOf(run);
  const wasAlive = presence === "alive";
  if (wasAlive && watch.signalled === undefined) {
    watch.signalled = run;
    deps.signalRun(run, TERMINATE_SIGNAL);
  }
  if (presence !== "gone") {
    await waitRunGone(deps, run);
  }
  if (end?.signal !== undefined) {
    return deps.signalExit(end.signal);
  }
  const exit = end?.exitCode ?? FAILED_EXIT;
  if (wasAlive && exit === 0) {
    return deps.signalExit(TERMINATE_SIGNAL);
  }
  return exit;
}

async function runEscaped(
  deps: EscapeWatchDeps,
  prepare: () => EscapeLaunch | undefined,
): Promise<number | undefined> {
  const watch: StopWatch = { isFinished: false };
  let input: EscapeLaunch | undefined;
  const stopped = Promise.withResolvers<number>();
  const runner = new AbortController();
  const release = deps.onSignal((signal: string): void => {
    if (watch.isFinished || input === undefined) {
      return;
    }
    const exit = forwardStop(deps, watch, input.dir, signal);
    if (exit !== undefined) {
      watch.isFinished = true;
      stopped.resolve(exit);
      runner.abort();
    }
  });
  // Preparation is synchronous. A stop triggered by the folder's appearance reaches the watch.
  input = prepare();
  if (input === undefined) {
    deps.guardStops();
    release();
    return undefined;
  }
  let spawnError: string | undefined;
  const ended = deps
    .spawnEscape(input.argv, escapeEnvOf(deps.env, input.dir), { abort: runner.signal })
    .catch((error: unknown): undefined => {
      spawnError = describeError(error);
    });
  const end = await Promise.race([stopped.promise, ended]);
  let exit: number | undefined;
  if (typeof end === "number") {
    exit = end;
  } else {
    const owner = watch.signalled ?? claimLaunch(deps, input.dir);
    if (owner === "launcher") {
      warnFallback(deps, { end, spawnError });
    } else {
      exit = await finishRunner(deps, { owner, watch, end });
    }
  }
  watch.isFinished = true;
  if (exit === undefined) {
    deps.guardStops();
    release();
  }
  deps.removeHandoffDir(input.dir);
  return exit;
}

export type { EscapedRun, EscapeLaunch, EscapeSpawnEnd, EscapeWatchDeps };
export { KILL_GIVE_UP_TICKS, runEscaped, TERM_ESCALATE_TICKS };
