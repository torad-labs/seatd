import { programNameOf } from "@seatd/client/seat-name";
import { seatNameAt } from "@seatd/client/seat-naming";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { Environment } from "@seatd/protocol/variable-names";
import { namesHeldBy, readListResult } from "@seatd/protocol/verb-results-roster";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { createStartRecordStore } from "../adapters/host-files/pipe-start-records.adapter.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import type { PipeProcessBindings } from "./pipe-launch.port.ts";
import type { RelaySink } from "./pipe-relay.service.ts";
import type { ChildExit, PipeChild, PipeHost, PipeRunDeps } from "./pipe-run.types.ts";
import { FORWARDED_SIGNALS, signalNumberOf } from "./pipe-signals.policy.ts";
import { startRecordsDirOf } from "./pipe-start-intent.policy.ts";
import { releaseSystemdScope } from "./pipe-systemd-scope.adapter.ts";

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
        return: async (): Promise<IteratorResult<Uint8Array>> => {
          await reader.cancel();
          return { value: undefined, done: true };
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

let isStdoutErrorGuarded = false;
let activeStdoutReject: ((error: Error) => void) | undefined;

function ensureStdoutErrorGuard(): void {
  if (isStdoutErrorGuarded) {
    return;
  }
  isStdoutErrorGuarded = true;
  // Bun emits an 'error' event on process.stdout on the next tick after write(bytes, cb) reports EPIPE.
  // Keeping a persistent listener absorbs that event and routes it to any active backpressure waiter.
  process.stdout.on("error", (error: Error) => {
    const reject = activeStdoutReject;
    activeStdoutReject = undefined;
    reject?.(error);
  });
}

/** Writes bytes to process.stdout honoring backpressure and flushing to the OS pipe before resolving. */
function writeStdoutWithBackpressure(bytes: Uint8Array): Promise<void> {
  if (bytes.length === 0) {
    return Promise.resolve();
  }
  ensureStdoutErrorGuard();
  if (process.stdout.destroyed || process.stdout.writableEnded) {
    return Promise.reject(new Error("stdout stream closed"));
  }
  return new Promise<void>((resolve, reject) => {
    let isCbDone = false;
    let isDrainDone = false;
    let isSettled = false;
    const cleanup = (): void => {
      process.stdout.off("drain", onDrain);
      process.stdout.off("close", onClose);
      if (activeStdoutReject === fail) {
        activeStdoutReject = undefined;
      }
    };
    const fail = (error: Error): void => {
      if (!isSettled) {
        isSettled = true;
        cleanup();
        reject(error);
      }
    };
    const finish = (): void => {
      if (!isSettled && isCbDone && isDrainDone) {
        isSettled = true;
        cleanup();
        resolve();
      }
    };
    const onDrain = (): void => {
      isDrainDone = true;
      finish();
    };
    const onClose = (): void => {
      fail(new Error("stdout closed before drain"));
    };
    activeStdoutReject = fail;
    const isFlushed = process.stdout.write(bytes, (error?: Error | null) => {
      if (error !== undefined && error !== null) {
        fail(error);
        return;
      }
      isCbDone = true;
      finish();
    });
    if (isFlushed) {
      isDrainDone = true;
      finish();
    } else {
      process.stdout.once("drain", onDrain);
      process.stdout.once("close", onClose);
    }
  });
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
  const recordsDir = startRecordsDirOf(env);
  return {
    env,
    ...(hostSessionOf(env) !== undefined &&
      recordsDir !== undefined && { startRecords: createStartRecordStore(recordsDir, err) }),
    cwd,
    self: (): SelfCommand => ownSelfCommand(host.linuxLauncherPid),
    launcher: host.launcher,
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
    desktop: { ...bindings.desktop, write: writeStdoutWithBackpressure },
    writeStdout: writeStdoutWithBackpressure,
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

export { createPipeProcessDeps, writeStdoutWithBackpressure };
