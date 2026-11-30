import { programNameOf } from "@seatd/client/seat-name";
import { seatNameAt } from "@seatd/client/seat-naming";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { Environment } from "@seatd/protocol/variable-names";
import { namesHeldBy, readListResult } from "@seatd/protocol/verb-results-roster";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import type { PipeProcessBindings } from "./pipe-launch.port.ts";
import type { RelaySink } from "./pipe-relay.service.ts";
import type { ChildExit, PipeChild, PipeHost, PipeRunDeps } from "./pipe-run.types.ts";
import { FORWARDED_SIGNALS, signalNumberOf } from "./pipe-signals.policy.ts";

/** The write end of a relayed program's input, flushed at every write so nothing waits in the launcher. */
function sinkOf(stdin: Bun.FileSink): RelaySink {
  return {
    // Either can reject once the program closed its input (EPIPE): both are awaited, so the relay hears it.
    write: async (bytes: Uint8Array): Promise<void> => {
      await stdin.write(bytes);
      await stdin.flush();
    },
    end: async (): Promise<void> => {
      await stdin.end();
    },
  };
}

/**
 * The program on the launcher's own standard output and error, handed over, never read or written here, and on its
 * own standard input too, or on a pipe the launcher writes when it relays the caller's input.
 */
/** How the launcher asks for its program to be started (`PipeRunDeps.start`). */
type StartOptions = Parameters<PipeRunDeps["start"]>[1];

function bytesOfReadable(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => {
      const reader = stream.getReader();
      return {
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          const read = await reader.read();
          if (read.done) {
            return { value: undefined, done: true };
          }
          return { value: read.value, done: false };
        },
      };
    },
  };
}

function startChild(
  argv: readonly string[],
  options: StartOptions & { readonly signals: ReadonlyMap<string, number> },
): PipeChild {
  if (options.isRelayed === true && options.isStdoutRelayed === true) {
    const child = Bun.spawn({
      cmd: [...argv],
      cwd: options.cwd,
      env: options.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    return childOf(child, {
      input: sinkOf(child.stdin),
      output: bytesOfReadable(child.stdout),
      signals: options.signals,
    });
  }
  if (options.isRelayed === true) {
    const child = Bun.spawn({
      cmd: [...argv],
      cwd: options.cwd,
      env: options.env,
      stdin: "pipe",
      stdout: "inherit",
      stderr: "inherit",
    });
    return childOf(child, { input: sinkOf(child.stdin), output: undefined, signals: options.signals });
  }
  const child = Bun.spawn({
    cmd: [...argv],
    cwd: options.cwd,
    env: options.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return childOf(child, { input: undefined, output: undefined, signals: options.signals });
}

function childOf(
  child: Bun.Subprocess,
  options: {
    readonly input: RelaySink | undefined;
    readonly output: AsyncIterable<Uint8Array> | undefined;
    readonly signals: ReadonlyMap<string, number>;
  },
): PipeChild {
  const exited = child.exited.then((code): ChildExit => {
    const signal = child.signalCode;
    if (signal === null) {
      return { code, signal: undefined };
    }
    return { code: undefined, signal: String(signal) };
  });
  return {
    pid: child.pid,
    input: options.input,
    ...(options.output !== undefined && { output: options.output }),
    exited,
    signal: (signal: string): void => {
      const number = signalNumberOf(options.signals, signal);
      if (number !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill(number);
      }
    },
  };
}

/** A path's absolute form against the folder, and a bare name's place on the launcher's PATH. */
function resolveCommand(command: string, cwd: string): string | undefined {
  if (command.startsWith("/")) {
    return command;
  }
  if (command.includes("/")) {
    return `${cwd}/${command}`;
  }
  return Bun.which(command, { cwd }) ?? undefined;
}

async function nameFor(input: {
  readonly program: string;
  readonly client: SeatdClient;
  readonly cwd: string;
}): Promise<string> {
  const listed = await input.client.call("list", { read: readListResult });
  let taken: ReadonlySet<string> = new Set<string>();
  if (listed.ok) {
    taken = namesHeldBy(listed.value.seats);
  }
  return await seatNameAt({ cwd: input.cwd, session: programNameOf(input.program), taken });
}

const SYSTEMCTL_PATHS = ["/usr/bin/systemctl", "/bin/systemctl"] as const;
const SCOPE_RELEASE_TIMEOUT_MS = 10_000;

async function resolveSystemctlPath(): Promise<string | undefined> {
  const checks = await Promise.all(
    SYSTEMCTL_PATHS.map(async (candidate) => ({
      candidate,
      exists: await Bun.file(candidate).exists(),
    })),
  );
  return checks.find((entry) => entry.exists)?.candidate;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function runSystemctlVerb(
  systemctl: string,
  verb: "stop" | "reset-failed",
  options: { readonly scope: string; readonly env: Record<string, string>; onError(line: string): void },
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = Bun.spawn({
      cmd: [systemctl, "--user", verb, options.scope],
      env: options.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        child.kill();
        resolve();
      }, SCOPE_RELEASE_TIMEOUT_MS);
    });
    await Promise.race([child.exited.then(() => undefined), timeout]);
  } catch (error: unknown) {
    options.onError(`seatd-pipe: systemctl --user ${verb} ${options.scope} failed: ${describeError(error)}`);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Stops any remaining descendants in a systemd scope and waits for it to unload before reuse. */
async function releaseSystemdScope(
  scope: string,
  env: Record<string, string>,
  onError: (line: string) => void,
): Promise<void> {
  if (!scope.endsWith(".scope")) {
    return;
  }
  const systemctl = await resolveSystemctlPath();
  if (systemctl === undefined) {
    return;
  }
  await runSystemctlVerb(systemctl, "stop", { scope, env, onError });
  await runSystemctlVerb(systemctl, "reset-failed", { scope, env, onError });
}

/**
 * `seatd-pipe`'s deps over its own process: its environment and folder, Bun's spawn, the daemon's socket, and the
 * host's membership and signals, which its composition chose for the platform (`composition/platform.ts`).
 */
function createPipeProcessDeps(host: PipeHost, bindings: PipeProcessBindings): PipeRunDeps {
  const env: Environment = Bun.env;
  const cwd = process.cwd();
  const err = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  const writeStdout = (bytes: Uint8Array): void => {
    process.stdout.write(bytes);
  };
  return {
    env,
    cwd,
    self: (): SelfCommand => ownSelfCommand(host.linuxLauncherPid),
    err,
    connect: async (root: string | undefined): Promise<Result<SeatdClient, string>> => {
      const connected = await bindings.connectToDaemon({ env, rootFlag: root });
      if (connected.ok) {
        return ok(connected.value);
      }
      return errOf(connected.error.reason);
    },
    start: (argv: readonly string[], options: StartOptions): PipeChild =>
      startChild(argv, { ...options, signals: host.signals }),
    desktop: { ...bindings.desktop, write: writeStdout },
    writeStdout,
    appendRecordLine: bindings.appendRecordLine,
    now: (): number => Date.now(),
    callerInput: (): AsyncIterable<Uint8Array> => process.stdin,
    resolve: (command: string) => resolveCommand(command, cwd),
    nameFor: (input: { readonly program: string; readonly client: SeatdClient }) =>
      nameFor({ ...input, cwd }),
    onSignal: (forward: (signal: string) => void): void => {
      for (const signal of FORWARDED_SIGNALS) {
        process.on(signal, () => forward(signal));
      }
    },
    membershipOf: (scope: string, pid: number) => host.membershipOf(scope, pid),
    signals: host.signals,
    sessionIdOfPid: (pid: number) => bindings.sessionIdOfPid(env, pid),
    hasTranscript: (sessionId: string, seatEnv?: Readonly<Record<string, string | undefined>>) =>
      bindings.hasTranscript({ env: seatEnv ?? env, cwd, sessionId }),
    releaseScope: (scope: string, seatEnv: Record<string, string>) =>
      releaseSystemdScope(scope, seatEnv, err),
    sleep: (ms: number) => Bun.sleep(ms),
  };
}

export { createPipeProcessDeps };
