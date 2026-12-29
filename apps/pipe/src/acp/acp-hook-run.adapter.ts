import {
  createHookEnvFileSync,
  readHookEnvFileSync,
  removeHookEnvFileSync,
} from "../adapters/host-files/hook-env-file.adapter.ts";
import { hostSignals } from "../composition/platform.ts";
import { describeError, errorCode } from "./acp-error.policy.ts";
import { captureOf, type PipeCapture } from "./acp-hook-capture.adapter.ts";
import type { HookEnvFile, HookRunInput, HookRunner, HookRunOutcome } from "./acp-hook-edge.types.ts";
import { type ChildEnv, childEnvWith, hookExportsOf } from "./acp-hook-env.policy.ts";

/*
 * Runs one Claude Code command hook for `seatd-pipe --agy`, as Claude Code runs it: the command is shell source from
 * the user's own settings, so it runs through `sh -c` in the session's folder (a seat's launch arguments stay argv; a
 * hook was always a shell line), with the event's JSON on stdin. Its environment is the translator's and what the
 * session adds (`CLAUDE_PROJECT_DIR`, SessionStart's exports, `CLAUDE_ENV_FILE`), each stripped of the translator's
 * credentials before they are merged (`acp-hook-env.policy.ts`). A hook still running at its timeout is killed with
 * its whole process group, as is one still running when the session ends (synchronously, so the group is gone
 * before the process may exit), and the run stops reading its output then, so a child that left the group and holds the
 * pipes never extends the wait (`acp-hook-capture.adapter.ts`: what the run had read is kept, an incomplete UTF-8 tail
 * flushed; output a hook writes in the same instant it is stopped may be dropped, and nothing waits for it); once the
 * hook exits, a child it left running holds the run for a moment at most, as
 * Claude Code's own run ends with its hook. Nothing a hook prints reaches the
 * translator's stdout, which is Desktop's stream-json wire. `CLAUDE_ENV_FILE` is a new owner-only file in a private
 * folder of its own (`hook-env-file.adapter.ts`), read back without following links, since what a hook writes there
 * becomes `agy`'s environment. The runner keeps every hook group still running and every env file not yet removed, so
 * a forced end (a second signal, or the bound on shutdown) kills and removes them synchronously before the process
 * exits, as no code runs after a launcher's SIGKILL.
 */

const SHELL = "/bin/sh";
/** Once the hook exited, how long a pipe a child of it still holds may take to hand over what the hook wrote. */
const EXIT_DRAIN_GRACE_MS = 100;
const TRAILING_SLASHES = /\/+$/u;

/** The hook's shell, which leads its process group in a session of its own: Bun's child, reaped once it has exited. */
type HookChild = Pick<Bun.Subprocess, "pid" | "exitCode" | "signalCode">;

/**
 * Signals the hook's process group through any process still in it: its shell, or, once the shell has exited and been
 * reaped, the children it left in the group; a group already gone is fine. `SIGKILL` ends it; `SIGTERM` tells it to
 * stop, as Claude Code tells a hook and all it started, since the shell a hook runs under hands no signal on.
 */
function signalHookGroup(child: HookChild, signal: "SIGKILL" | "SIGTERM"): void {
  const isReaped = child.exitCode !== null || child.signalCode !== null;
  const delivery = hostSignals().signalGroup(
    { pgid: child.pid, leader: { kind: "child", isReaped } },
    signal,
  );
  if (delivery === "refused" || delivery === "unknown") {
    process.stderr.write(
      `seatd-pipe: could not send ${signal} to hook process group ${child.pid}: the system answered ${delivery}\n`,
    );
  }
}

/**
 * How the run ends: the hook and its pipes are done; the hook exited and a child it left behind still holds a pipe,
 * which is given only a moment to hand over what the hook wrote; or the timeout came first.
 */
function runEndOf(
  child: Bun.Subprocess<Blob, "pipe", "pipe">,
  options: {
    readonly pipes: readonly PipeCapture[];
    readonly timeoutMs: number;
    readonly signal: AbortSignal | undefined;
    readonly until: AbortSignal | undefined;
  },
): { readonly ending: Promise<"ended" | "timeout">; cancel(): void } {
  const deadline = Promise.withResolvers<"timeout">();
  const timer = setTimeout(() => deadline.resolve("timeout"), options.timeoutMs);
  // The session ended or its end ran out of time: the hook's group is killed now, before the process may exit.
  const onSessionEnd = (): void => {
    signalHookGroup(child, "SIGKILL");
    deadline.resolve("timeout");
  };
  options.signal?.addEventListener("abort", onSessionEnd, { once: true });
  // What it was told of is over: the hook is told to stop, and ends by itself or at its timeout.
  const onOver = (): void => signalHookGroup(child, "SIGTERM");
  options.until?.addEventListener("abort", onOver, { once: true });
  const done = Promise.all([child.exited, ...options.pipes.map((pipe) => pipe.ended)]).then(
    () => "ended" as const,
  );
  const afterExit = child.exited.then(async () => {
    await Bun.sleep(EXIT_DRAIN_GRACE_MS);
    return "ended" as const;
  });
  return {
    ending: Promise.race([done, afterExit, deadline.promise]),
    cancel: (): void => {
      clearTimeout(timer);
      // A finished hook's group is never signalled later, nor kept for the session's life.
      options.signal?.removeEventListener("abort", onSessionEnd);
      options.until?.removeEventListener("abort", onOver);
    },
  };
}

/** What a forced end must reach at once: every hook group still running, and every env file not yet removed. */
interface LiveHookParts {
  readonly groups: Set<HookChild>;
  readonly envFiles: Set<string>;
}

async function runHookCommand(
  input: HookRunInput,
  options: { readonly cwd: string; readonly parentEnv: ChildEnv; readonly live: LiveHookParts },
): Promise<HookRunOutcome> {
  let child: Bun.Subprocess<Blob, "pipe", "pipe">;
  try {
    child = Bun.spawn({
      cmd: [SHELL, "-c", input.command],
      cwd: options.cwd,
      env: childEnvWith(options.parentEnv, input.env),
      stdin: new Blob([input.stdin]),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (error) {
    return { exitCode: undefined, stdout: "", stderr: String(error), isTimedOut: false };
  }
  options.live.groups.add(child);
  let exitCode: number | undefined;
  void child.exited
    .then((code: number): void => {
      exitCode = code;
    })
    .finally((): void => {
      options.live.groups.delete(child);
    })
    .catch((error: unknown): void => {
      process.stderr.write(`seatd-pipe: hook child exit watch failed: ${describeError(error)}\n`);
    });
  if (input.signal?.aborted === true) {
    signalHookGroup(child, "SIGKILL");
  }
  const stdout = captureOf(child.stdout);
  const stderr = captureOf(child.stderr);
  const { timeoutMs, signal, until } = input;
  const end = runEndOf(child, { pipes: [stdout, stderr], timeoutMs, signal, until });
  const how = await end.ending;
  end.cancel();
  const isTimedOut = how === "timeout" && exitCode === undefined;
  if (isTimedOut) {
    signalHookGroup(child, "SIGKILL");
  }
  // Whatever still holds a pipe (a child that left the hook's group) never holds the run.
  stdout.stop();
  stderr.stop();
  return { exitCode, stdout: stdout.text(), stderr: stderr.text(), isTimedOut };
}

function createPrivateEnvFileInAny(tempDirs: readonly string[]): string | undefined {
  let lastError: unknown;
  for (const tempDir of tempDirs) {
    try {
      return createHookEnvFileSync(
        tempDir.replace(TRAILING_SLASHES, ""),
        `seatd-hook-env-${crypto.randomUUID()}`,
      );
    } catch (error: unknown) {
      lastError = error;
    }
  }
  if (lastError !== undefined) {
    process.stderr.write(`seatd-pipe: could not create hook env file: ${describeError(lastError)}\n`);
  }
  return undefined;
}

function openPrivateEnvFile(
  tempDirs: readonly string[],
  options: { readonly parentEnv: ChildEnv; readonly live: LiveHookParts },
): Promise<HookEnvFile | undefined> {
  const path = createPrivateEnvFileInAny(tempDirs);
  if (path === undefined) {
    return Promise.resolve(undefined);
  }
  options.live.envFiles.add(path);
  return Promise.resolve({
    path,
    // A hook may remove the file or put a link or a pipe in its place; then it exported nothing.
    exports: (): Promise<Readonly<Record<string, string>>> =>
      Promise.resolve(hookExportsOf(readHookEnvFileSync(path), options.parentEnv)),
    remove: (): Promise<void> => {
      options.live.envFiles.delete(path);
      removeHookEnvFileSync(path);
      return Promise.resolve();
    },
  });
}

/** Kills every hook group still running and removes every env file still there, at once, before a forced exit. */
function stopLiveHooksSync(live: LiveHookParts): void {
  for (const child of live.groups) {
    signalHookGroup(child, "SIGKILL");
  }
  live.groups.clear();
  for (const path of live.envFiles) {
    try {
      removeHookEnvFileSync(path);
    } catch (error: unknown) {
      // Gone already, or never to be reached; the process is exiting either way.
      if (errorCode(error) !== "ENOENT") {
        process.stderr.write(`seatd-pipe: could not remove hook env file ${path}: ${describeError(error)}\n`);
      }
    }
  }
  live.envFiles.clear();
}

/** The runner for a session in `cwd` whose translator runs with `parentEnv`; env files go in the first writable temp folder. */
function createHookRunner(options: {
  readonly cwd: string;
  readonly parentEnv: ChildEnv;
  readonly tempDir?: string | undefined;
  readonly tempDirs?: readonly string[] | undefined;
}): HookRunner {
  const { cwd, parentEnv } = options;
  let tempDirs: readonly string[] = options.tempDirs ?? [];
  if (tempDirs.length === 0 && options.tempDir !== undefined) {
    tempDirs = [options.tempDir];
  }
  const live: LiveHookParts = { groups: new Set(), envFiles: new Set() };
  return {
    run: (input: HookRunInput): Promise<HookRunOutcome> => runHookCommand(input, { cwd, parentEnv, live }),
    openEnvFile: (): Promise<HookEnvFile | undefined> => openPrivateEnvFile(tempDirs, { parentEnv, live }),
    stopSync: (): void => stopLiveHooksSync(live),
  };
}

export { createHookRunner };
