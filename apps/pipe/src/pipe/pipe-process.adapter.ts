import type { SeatdClient } from "@seatd/client/seatd-client";
import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { ownBuildIdentity, starterBuildEntry } from "@seatd/protocol/build-identity";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { Environment } from "@seatd/protocol/variable-names";
import { groupCpusCommand } from "../adapters/host-files/group-cpus.adapter.ts";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { createStartMark } from "../adapters/host-files/pipe-start-mark.adapter.ts";
import { createStartRecordStore } from "../adapters/host-files/pipe-start-records.adapter.ts";
import { realPlaceOf } from "../adapters/host-files/real-place.adapter.ts";
import { openProcessEvents } from "../processes/open-process-events.service.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import type { PipeProcessBindings } from "./pipe-launch.port.ts";
import { forwardToStdout, writeStdoutWithBackpressure } from "./pipe-output-writer.adapter.ts";
import type { RelaySink } from "./pipe-relay.service.ts";
import { ProgramEnded } from "./pipe-relay-framing.policy.ts";
import type { ChildExit, PipeChild, PipeHost, PipeRunDeps, StartMark } from "./pipe-run.types.ts";
import { freeSeatNameIn, type UnnamedSeat } from "./pipe-seat-name.service.ts";
import { FORWARDED_SIGNALS, signalNumberOf } from "./pipe-signals.policy.ts";
import { startRecordsDirOf } from "./pipe-start-intent.policy.ts";
import { startMarkDirPrefixesOf } from "./pipe-start-mark.policy.ts";
import { releaseSystemdScope } from "./pipe-systemd-scope.adapter.ts";
import { SYSTEM_TIMER } from "./pipe-timer.service.ts";

/** A program lets go of its input a moment before its end is seen, and how long that moment may last. */
const ENDING_MS = 250;
/** Few enough bytes that a program's input takes all of them or none. More can go in in parts, the program ending between. */
const OPENING_BYTES = 1024;
interface InputEnd extends Pick<Bun.Subprocess<"pipe">, "exitCode" | "signalCode" | "exited"> {
  readonly stdin: Pick<Bun.FileSink, "write" | "flush" | "end">;
}

function hasEnded(child: InputEnd): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

interface Sending {
  /** Whether it failed before this turn of the event loop was over. */
  readonly isRefused: boolean;
  readonly isDone: Promise<unknown>;
}

/** Writes and flushes in this one turn, so that no other caller's bytes come between those of two sendings. */
function send(stdin: InputEnd["stdin"], bytes: Uint8Array): Sending {
  const steps: (number | Promise<number>)[] = [];
  try {
    steps.push(stdin.write(bytes));
    steps.push(stdin.flush());
  } catch (error: unknown) {
    steps.push(Promise.reject(error));
  }
  return {
    isRefused: steps.some((step) => Bun.peek.status(step) === "rejected"),
    isDone: Promise.all(steps),
  };
}

/** The write end of a relayed program's input, flushed at every write so nothing waits in the launcher. */
function sinkOf(child: InputEnd): RelaySink {
  const { stdin } = child;
  let isWaitedFor = false;
  return {
    // Either can reject once the program closed its input (EPIPE): both are awaited, so the relay hears it.
    write: async (bytes: Uint8Array): Promise<void> => {
      // Bun closes the input of a program it has seen end, and then takes what is written as written.
      if (hasEnded(child)) {
        throw new ProgramEnded("the program has ended");
      }
      const opening = send(stdin, bytes.subarray(0, OPENING_BYTES));
      const sendings = [opening.isDone];
      if (!opening.isRefused && bytes.length > OPENING_BYTES) {
        sendings.push(send(stdin, bytes.subarray(OPENING_BYTES)).isDone);
      }
      try {
        await Promise.all(sendings);
      } catch (error: unknown) {
        // What had begun to go in is the program's to miss. What was refused from its first byte is not, if it was ending.
        if (opening.isRefused && !isWaitedFor) {
          isWaitedFor = true;
          await Promise.race([child.exited, Bun.sleep(ENDING_MS)]);
        }
        if (opening.isRefused && hasEnded(child)) {
          throw new ProgramEnded("the program has ended", { cause: error });
        }
        throw error;
      }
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
      input: sinkOf(child),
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
    return childOf(child, { input: sinkOf(child), output: undefined, signals: options.signals });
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

/** The folders seatd takes the scope's own programs from, never the caller's PATH, where another `flock` may be. */
const SYSTEM_PROGRAM_PATH = "/usr/bin:/bin:/usr/local/bin";

function systemProgram(name: string): string | undefined {
  return Bun.which(name, Object.fromEntries([["PATH", SYSTEM_PROGRAM_PATH]])) ?? undefined;
}

/** A start mark made with the host's `flock`, or none on a host without it. */
function startMarkOn(env: Environment): StartMark | undefined {
  const flock = systemProgram("flock");
  if (flock === undefined) {
    return undefined;
  }
  return createStartMark({ flock, dirPrefixes: startMarkDirPrefixesOf(env) });
}

function processEventsOf(
  host: PipeHost,
  through: Pick<Parameters<typeof openProcessEvents>[0], "connect" | "err">,
): ReturnType<typeof openProcessEvents> {
  return openProcessEvents({
    ...through,
    own: () => host.openProcessEvents?.(),
    timer: SYSTEM_TIMER,
    launcher: process.pid,
  });
}

/**
 * `seatd-pipe`'s deps over its own process: its environment and folder, Bun's spawn, the daemon's socket, and the
 * host's membership and signals, which its composition chose for the platform (`composition/platform.ts`).
 */
function createPipeProcessDeps(host: PipeHost, bindings: PipeProcessBindings): PipeRunDeps {
  const env: Environment = Bun.env;
  const starterEnv = Object.fromEntries([starterBuildEntry(ownBuildIdentity(Bun.version))]);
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
    // Each program the launcher starts is told the launcher's build, so a translator it starts can say when an
    // install replaced it while this launcher ran (build-identity.ts).
    start: (argv: readonly string[], options: StartOptions): PipeChild =>
      startChild(argv, { ...options, env: { ...options.env, ...starterEnv }, signals: host.signals }),
    startMark: () => startMarkOn(env),
    groupCpusCommand: (group: string) =>
      groupCpusCommand({ env, group, taskset: systemProgram("taskset"), err }),
    desktop: { ...bindings.desktop, write: writeStdoutWithBackpressure },
    writeStdout: forwardToStdout,
    appendRecordLine: bindings.appendRecordLine,
    now: (): number => Date.now(),
    timer: SYSTEM_TIMER,
    callerInput: (): AsyncIterable<Uint8Array> => process.stdin,
    resolve: (command: string) => resolveCommand(command, cwd),
    nameFor: (input: UnnamedSeat) => freeSeatNameIn(cwd, input),
    onSignal: (forward: (signal: string) => void): void => {
      for (const signal of FORWARDED_SIGNALS) {
        process.on(signal, () => forward(signal));
      }
    },
    membershipOf: (scope: string, pid: number) => host.membershipOf(scope, pid),
    signals: host.signals,
    processes: host.processes,
    openProcessEvents: (root: string | undefined) =>
      processEventsOf(host, { connect: () => bindings.connectToDaemon({ env, rootFlag: root }), err }),
    ...(host.pathLease !== undefined && { pathLease: host.pathLease }),
    sessionIdOfPid: (pid: number) => bindings.sessionIdOfPid(env, pid),
    realPlaceOf,
    hasTranscript: (sessionId: string, seatEnv?: Readonly<Record<string, string | undefined>>) =>
      bindings.hasTranscript({ env: seatEnv ?? env, cwd, sessionId }),
    releaseScope: (scope: string, seatEnv: Record<string, string>) =>
      releaseSystemdScope(scope, seatEnv, err),
    sleep: (ms: number) => Bun.sleep(ms),
  };
}

export { childOf, createPipeProcessDeps, sinkOf };
