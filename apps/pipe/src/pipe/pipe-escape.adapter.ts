import type { Read } from "@seatd/host/process-facts.port";
import type { ExactProcess, PidOnly, Presence, ProcessSignals } from "@seatd/host/process-signals.port";
import {
  claimHandoffSync,
  createHandoffDirSync,
  readHandoffSync,
  readReadySync,
  removeHandoffDirSync,
  writeHandoffSync,
  writeReadyStartSync,
  writeReadySync,
} from "../adapters/host-files/pipe-escape-handoff.adapter.ts";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { ESCAPE_MARKER, type SelfCommand } from "./pipe-escape.policy.ts";
import type { PipeEscapeDeps } from "./pipe-escape.service.ts";
import {
  droppedEnvNamesOf,
  type HandoffRead,
  readyRunOf,
  readyStartFileOf,
} from "./pipe-escape-handoff.policy.ts";
import type { EscapedRun, EscapeSpawnEnd } from "./pipe-escape-watch.service.ts";
import { FORWARDED_SIGNALS } from "./pipe-signals.policy.ts";

/*
 * The escape's confined Linux I/O (11-bun-native-policy.md, the `systemd-run` row): this process's own status,
 * the PATH look, the bus sockets and the spawn, with the hand-off folder's files in their own host-files
 * adapter. Nothing here runs off Linux: composition hands it the platform, and the service asks for none of it
 * elsewhere, so the darwin path never reads `/proc`. The launcher names itself only through `self`, which the
 * service calls once the escape is going ahead, so a launch that stays in place never resolves it. Stops go
 * straight to the escaped run's process — same user, same pid namespace — by its pid and the start of its life, so
 * no second route to the manager is needed, none can disagree with the one `systemd-run` took, and a process given
 * the pid after the run ended is never reached.
 */

/** One step of a watch: short, because it ends the moment the ready file stands, the run ends, or a pid goes. */
const WATCH_POLL_MS = 25;
/** The listener count at which the stop guard below is the only one holding a signal, and so must act on it. */
const SOLE_LISTENER_COUNT = 1;

/**
 * This launcher as a command, for `systemd-run` to run again. It is named by this process's own
 * `/proc/<pid>/exe`, never the literal `/proc/self/exe`: a unit's process is forked by the manager, and a
 * seat's scope wrapper is `systemd-run` itself, so `self` there would name one of them. That holds from source
 * too, where the entry script follows as a word.
 */
function escapeSelfOf(): SelfCommand {
  return ownSelfCommand(process.pid);
}

const STATUS_UNAVAILABLE_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);
const SOCKET_ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"]);

function hasErrnoCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.has(error.code);
}

async function readOwnStatus(): Promise<string | undefined> {
  try {
    return await Bun.file("/proc/self/status").text();
  } catch (error: unknown) {
    if (hasErrnoCode(error, STATUS_UNAVAILABLE_CODES)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Whether `path` is a socket, by its stat: `Bun.file(path).exists()` answers false for a Unix socket, so the
 * bus would read as absent on every machine that has one.
 */
async function isSocketFile(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isSocket();
  } catch (error: unknown) {
    if (hasErrnoCode(error, SOCKET_ABSENT_CODES)) {
      return false;
    }
    throw error;
  }
}

/**
 * Starts the escape on the launcher's own three streams and answers with how `systemd-run --wait` itself ended:
 * its exit, which for a waited-for unit is the unit's, and the signal that ended the runner when one did, which
 * no exit number alone can tell from a unit that chose it. `detached` puts `systemd-run` in a session of its own
 * (`setsid`), as the shell launcher did, so a Stop sent to the launcher's process group cannot end it before the
 * session it waits for. Standard error is inherited with the unit's, so a `systemd-run` that cannot reach the
 * bus says so in its own words, above the launcher's one line.
 */
async function spawnEscapeProcess(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  options: { readonly abort: AbortSignal },
): Promise<EscapeSpawnEnd> {
  const child = Bun.spawn({
    cmd: [...argv],
    env: { ...env },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    detached: true,
    signal: options.abort,
    // A cancelled launch no longer needs the runner holding its inherited streams, even if stuck.
    killSignal: "SIGKILL",
  });
  const exitCode = await child.exited;
  const signal = child.signalCode;
  if (signal === null) {
    return { exitCode };
  }
  return { exitCode, signal: String(signal) };
}

/**
 * Sends `signal` straight to the escaped run's own process, best effort: the outer launcher stays to answer
 * with the unit's exit, so what would have ended it ends the program in its place instead. Only that very life of
 * the pid is signalled; a run whose start is not known is sent nothing.
 */
function signalEscapedRun(
  signals: ProcessSignals,
  sending: { readonly run: EscapedRun; readonly signal: string },
): void {
  const { run, signal } = sending;
  if (run.start === undefined) {
    process.stderr.write(`seatd-pipe: ${signal} was not sent to pid ${run.pid}: its start is not known\n`);
    return;
  }
  const delivery = signals.signal(run, signal);
  if (delivery === "refused" || delivery === "unknown") {
    process.stderr.write(
      `seatd-pipe: ${signal} was not sent to pid ${run.pid}: the system answered ${delivery}\n`,
    );
  }
}

/**
 * The call that leaves this process's stops held by one guard, however often it is made: two guards would each
 * see another listener and neither would ever act. The guard ends the process with the signal's own exit, but
 * only while it is the signal's sole listener; the moment anything else handles a stop (the program's forwarding,
 * once it is installed) the guard yields to it, and if that handler later comes off, the guard is sole again and
 * a stop in that hand-over is held, never dropped. It exits rather than letting the signal land, because a
 * service's main process ended by a signal is not what `systemd-run --wait` reports: it answers 0 for some
 * signals and 255 for others, where a run in place would have ended 128 and the signal's number.
 */
function stopGuardOf(signalExit: (signal: string) => number): () => void {
  let hasInstalled = false;
  return (): void => {
    if (hasInstalled) {
      return;
    }
    hasInstalled = true;
    for (const signal of FORWARDED_SIGNALS) {
      process.on(signal, (): void => {
        if (process.listenerCount(signal) === SOLE_LISTENER_COUNT) {
          process.exit(signalExit(signal));
        }
      });
    }
  };
}

/**
 * Puts each signal that would end this process into `forward`'s hands instead of letting it land, and answers
 * with the call that gives them back, so nothing of the escape outlives the escape itself.
 */
function forwardSignals(forward: (signal: string) => void): () => void {
  const handlers: { signal: string; handler(): void }[] = [];
  for (const signal of FORWARDED_SIGNALS) {
    const handler = (): void => {
      forward(signal);
    };
    process.on(signal, handler);
    handlers.push({ signal, handler });
  }
  return (): void => {
    for (const { signal, handler } of handlers) {
      process.off(signal, handler);
    }
  };
}

/** This process's own uid, for telling the hand-off folder's files from another user's put in their place. */
function ownUid(): number {
  return process.getuid?.() ?? -1;
}

/**
 * Makes this process's environment the hand-off's: its pairs go in, and everything else that is not the
 * manager's own per-unit names comes out, since the runtime may already have loaded more (an `.env` file
 * first) before the hand-off was taken. One forwarded name never arrives: `process.env` cannot hold
 * `__proto__` as a name, whatever the hand-off carries.
 */
function restoreOwnEnv(values: Readonly<Record<string, string>>): void {
  for (const name of droppedEnvNamesOf(Object.keys(process.env), values)) {
    delete process.env[name];
  }
  for (const [name, value] of Object.entries(values)) {
    process.env[name] = value;
  }
}

/**
 * The escape's deps over this process: the platform and the host's signal exits come from composition, which
 * read them once. Builds nothing and reads nothing.
 */
function createPipeEscapeDeps(options: {
  readonly isLinux: boolean;
  readonly signals: ProcessSignals;
  signalExit(signal: string): number;
}): PipeEscapeDeps {
  const { signals } = options;
  return {
    isLinux: options.isLinux,
    env: Bun.env,
    pid: process.pid,
    err: (line: string): void => {
      process.stderr.write(`${line}\n`);
    },
    self: escapeSelfOf,
    readStatus: readOwnStatus,
    systemdRunPath: (): string | undefined => Bun.which("systemd-run") ?? undefined,
    isSocket: isSocketFile,
    spawnEscape: spawnEscapeProcess,
    onSignal: forwardSignals,
    signalRun: (run: EscapedRun, signal: string): void => signalEscapedRun(signals, { run, signal }),
    presenceOf: (run: ExactProcess | PidOnly): Presence => signals.presenceOf(run),
    signalExit: options.signalExit,
    guardStops: stopGuardOf(options.signalExit),
    claimHandoff: claimHandoffSync,
    createHandoffDir: createHandoffDirSync,
    writeHandoff: writeHandoffSync,
    readHandoff: (path: string): HandoffRead => readHandoffSync(path, ownUid()),
    writeReady: (path: string, pid: number): boolean => {
      // The start first, best effort: a ready file without one is read as an earlier build's, by the pid's life then.
      const life = signals.lifeOf(pid);
      if (life.kind === "known") {
        writeReadyStartSync(readyStartFileOf(path, pid), life.value.start);
      }
      return writeReadySync(path, pid);
    },
    readyRun: (path: string): EscapedRun | undefined =>
      readyRunOf({
        readyText: readReadySync(path, ownUid()),
        startTextOf: (pid: number): string | undefined =>
          readReadySync(readyStartFileOf(path, pid), ownUid()),
        lifeOf: (pid: number): Read<ExactProcess> => signals.lifeOf(pid),
      }),
    removeHandoffDir: removeHandoffDirSync,
    waitTick: async (): Promise<void> => {
      await Bun.sleep(WATCH_POLL_MS);
    },
    restoreEnv: restoreOwnEnv,
    clearEscapeMarker: (): void => {
      delete process.env[ESCAPE_MARKER];
    },
  };
}

export { createPipeEscapeDeps };
