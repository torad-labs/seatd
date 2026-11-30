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
  killPid(pid: number, signal: string): void;
  isPidAlive(pid: number): boolean;
  signalExit(signal: string): number;
  claimHandoff(path: string): HandoffClaim;
  readyPid(path: string): number | undefined;
  removeHandoffDir(dir: string): void;
  waitTick(): Promise<void>;
  guardStops(): void;
}

/**
 * The launcher needs to know who owns the launch only at a stop or the runner's end. A ready file is
 * not a claim: if the launcher can still unlink the ticket, only it can launch. If the child unlinked
 * first, its pid is already published. Any other failure is not proof that either side won.
 */
function claimLaunch(deps: EscapeWatchDeps, dir: string): number | "launcher" | "unknown" {
  const claim = deps.claimHandoff(handoffFileOf(dir));
  if (claim === "claimed") {
    return "launcher";
  }
  if (claim === "absent") {
    return deps.readyPid(readyFileOf(dir)) ?? "unknown";
  }
  return "unknown";
}

interface EscapeLaunch {
  readonly argv: readonly string[];
  readonly dir: string;
}

interface StopWatch {
  signalledPid?: number;
  isFinished: boolean;
}

/** Claims synchronously on the first stop, so signals cannot be lost while waiting for the runner. */
function forwardStop(
  deps: EscapeWatchDeps,
  watch: StopWatch,
  dir: string,
  signal: string,
): number | undefined {
  if (watch.signalledPid === undefined) {
    const owner = claimLaunch(deps, dir);
    if (typeof owner !== "number") {
      return deps.signalExit(signal);
    }
    watch.signalledPid = owner;
  }
  deps.killPid(watch.signalledPid, signal);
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

function waitPidGone(deps: EscapeWatchDeps, pid: number): Promise<void> {
  if (!deps.isPidAlive(pid)) {
    return Promise.resolve();
  }
  const gone = Promise.withResolvers<void>();
  let ticks = 0;
  let hasEscalated = false;
  const poll = (): void => {
    if (!deps.isPidAlive(pid)) {
      gone.resolve();
      return;
    }
    ticks += 1;
    if (!hasEscalated && ticks >= TERM_ESCALATE_TICKS) {
      hasEscalated = true;
      ticks = 0;
      deps.killPid(pid, KILL_SIGNAL);
    } else if (hasEscalated && ticks >= KILL_GIVE_UP_TICKS) {
      deps.err(`seatd-pipe: escaped process ${pid} did not exit after ${KILL_SIGNAL}; continuing`);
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
    readonly owner: number | "unknown";
    readonly watch: StopWatch;
    readonly end: EscapeSpawnEnd | undefined;
  },
): Promise<number> {
  const { owner, watch, end } = input;
  if (owner === "unknown") {
    deps.err("seatd-pipe: the escape could not settle the launch's hand-off");
    return FAILED_EXIT;
  }
  const pid = owner;
  // A surviving service still holds the caller's streams. Stop it only if no stop went there already.
  const wasAlive = deps.isPidAlive(pid);
  if (wasAlive) {
    if (watch.signalledPid === undefined) {
      watch.signalledPid = pid;
      deps.killPid(pid, TERMINATE_SIGNAL);
    }
    await waitPidGone(deps, pid);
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
    const owner = watch.signalledPid ?? claimLaunch(deps, input.dir);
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

export type { EscapeLaunch, EscapeSpawnEnd, EscapeWatchDeps };
export { KILL_GIVE_UP_TICKS, runEscaped, TERM_ESCALATE_TICKS };
