import type { Membership } from "@seatd/host/containment-membership.port";
import { signalNumbersOf } from "@seatd/host/signal-numbers";
import { inputOf, outputOf } from "./_pipe-desktop.ts";
import { connectToStandIn } from "./_pipe-stand-in.ts";
import { ADMIT_DEADLINE_MS } from "./pipe-admit.service.ts";
import { EXIT_REPORT_MS } from "./pipe-exit-report.service.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "./pipe-run.types.ts";
import { SCOPE_POLL_MS } from "./pipe-scope.service.ts";
import { SYSTEM_TIMER } from "./pipe-timer.service.ts";

/*
 * Test processes start in the caller's containment and move, become unreadable or exit on cue. The host reports
 * membership from that table and talks to the stand-in's socket. Tests control the admission deadline and can hold
 * containment looks; other waits are short.
 */

const FIRST_PID = 4100;
/** The containment the caller's processes run in, which no seat's is. */
const CALLER_UNIT = "app-desktop.scope";
/** A wait the launcher paces itself by, which the tests need not sit through. */
const SHORT_WAIT_MS = 1;

/** A process the launcher started: what it was started with, and the test's hand on its life. */
interface FakeProcess {
  readonly argv: readonly string[];
  /** The folder it was started in. */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly pid: number;
  /** What reached its input, for a relayed process; undefined when it has the launcher's own. */
  readonly read: string[] | undefined;
  /** Every signal the launcher sent it, as the host reports it. */
  readonly signals: string[];
  /** The process writes a line on its standard output, for a process whose output the launcher relays. */
  say(line: string): void;
  /** The process moves into the containment, as a wrapper moves itself into the seat's. */
  moveTo(unit: string): void;
  /** The host can no longer say where the process is, as on a host whose containment cannot be read. */
  unreadable(): void;
  /** The process's input closes, as a program that dies at once leaves it: every later write to it fails. */
  closeInput(): void;
  end(exit: ChildExit): void;
}

/** The host's processes, the caller's end of the launcher's input, and the admission deadline. */
interface Host {
  readonly started: FakeProcess[];
  /** The caller writes to the launcher's standard input. */
  send(text: string): void;
  /** The caller closes its end of the launcher's standard input. */
  close(): void;
  /** Whether the launcher still has the caller's input stream open for reading. */
  isReadingCaller(): boolean;
  /** Fires the admission deadline, as five seconds with no plan would. */
  passDeadline(): void;
  /**
   * Time between the launcher's looks at a containment stands still from now on, so a launcher that waits to see its
   * program in its containment waits for good.
   */
  holdLooks(): void;
  /** Time between the looks at a containment runs again, and every look held meanwhile goes on. */
  releaseLooks(): void;
  /** What happens to each process as it starts, by its place in the order. */
  onStart(each: (process: FakeProcess, index: number) => void): void;
  /** What happens to each signal the launcher sends, as a program that ends on one would. */
  onSignal(each: (process: FakeProcess, signal: string) => void): void;
  /** Records the session id a running process wrote to its session record file. */
  setSessionId(pid: number, sessionId: string): void;
  /** Marks whether `sessionId` already has a persisted transcript on disk (defaults to true). */
  setHasTranscript(sessionId: string, hasTranscript: boolean): void;
  /** Scope names released between an old child exiting and its replacement starting. */
  readonly releasedScopes: string[];
}

/**
 * Where the table places `pid` against `scope`: inside the containment it sits in, outside any other and once it
 * ended, unknown when the test made it unreadable.
 */
function membershipIn(
  units: ReadonlyMap<number, string | undefined>,
  asked: { readonly scope: string; readonly pid: number },
): Exclude<Membership, "entering"> {
  if (!units.has(asked.pid)) {
    return "outside";
  }
  const unit = units.get(asked.pid);
  if (unit === undefined) {
    return "unknown";
  }
  if (unit === asked.scope) {
    return "inside";
  }
  return "outside";
}

/** How a process is started: its environment, and whether the launcher relays its input and its output. */
interface StartOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly isRelayed?: boolean;
  readonly isStdoutRelayed?: boolean;
}

interface TableHooks {
  onStart(process: FakeProcess, index: number): void;
  onSignal(process: FakeProcess, signal: string): void;
}

function makeFakeProcess(
  state: {
    readonly started: FakeProcess[];
    readonly units: Map<number, string | undefined>;
    readonly sessions: Map<number, string>;
    readonly hooks: TableHooks;
  },
  argv: readonly string[],
  options: StartOptions,
): PipeChild {
  const pid = FIRST_PID + state.started.length;
  const stdout = outputOf(options.isStdoutRelayed);
  const ended = Promise.withResolvers<ChildExit>();
  state.units.set(pid, CALLER_UNIT);
  const stdin = inputOf(options.isRelayed);
  const signals: string[] = [];
  const process: FakeProcess = {
    argv,
    cwd: options.cwd,
    env: options.env,
    pid,
    read: stdin.read,
    signals,
    say: stdout.say,
    moveTo: (unit: string): void => {
      state.units.set(pid, unit);
    },
    unreadable: (): void => {
      state.units.set(pid, undefined);
    },
    closeInput: stdin.close,
    end: (exit: ChildExit): void => {
      state.units.delete(pid);
      state.sessions.delete(pid);
      stdout.close();
      ended.resolve(exit);
    },
  };
  state.started.push(process);
  state.hooks.onStart(process, state.started.length - 1);
  return {
    pid,
    input: stdin.input,
    output: stdout.output,
    exited: ended.promise,
    signal: (signal: string): void => {
      signals.push(signal);
      state.hooks.onSignal(process, signal);
    },
  };
}

/** The program's start and its end, on the host's table. */
function processTable(): {
  readonly host: Host;
  start(argv: readonly string[], options: StartOptions): PipeChild;
  callerInput(): AsyncIterable<Uint8Array>;
  membershipOf(scope: string, pid: number): Membership;
  sessionIdOfPid(pid: number): Promise<string | undefined>;
  hasTranscript(sessionId: string): Promise<boolean>;
  releaseScope(scope: string): Promise<void>;
  readonly deadline: Promise<void>;
  heldLook(): Promise<void> | undefined;
} {
  const started: FakeProcess[] = [];
  const units = new Map<number, string | undefined>();
  const sessions = new Map<number, string>();
  const transcripts = new Map<string, boolean>();
  const releasedScopes: string[] = [];
  const deadline = Promise.withResolvers<void>();
  let heldLooks: PromiseWithResolvers<void> | undefined;
  const hooks: TableHooks = { onStart: () => undefined, onSignal: () => undefined };
  const caller = callerEnd();
  const host: Host = {
    started,
    releasedScopes,
    send: caller.send,
    close: caller.close,
    isReadingCaller: caller.isReading,
    passDeadline: (): void => deadline.resolve(),
    holdLooks: (): void => {
      heldLooks ??= Promise.withResolvers<void>();
    },
    releaseLooks: (): void => {
      heldLooks?.resolve();
      heldLooks = undefined;
    },
    onStart: (each: (process: FakeProcess, index: number) => void): void => {
      hooks.onStart = each;
    },
    onSignal: (each: (process: FakeProcess, signal: string) => void): void => {
      hooks.onSignal = each;
    },
    setSessionId: (pid: number, sessionId: string): void => {
      sessions.set(pid, sessionId);
    },
    setHasTranscript: (sessionId: string, hasTranscript: boolean): void => {
      transcripts.set(sessionId, hasTranscript);
    },
  };
  return {
    host,
    start: (argv: readonly string[], options: StartOptions): PipeChild =>
      makeFakeProcess({ started, units, sessions, hooks }, argv, options),
    callerInput: caller.input,
    membershipOf: (scope: string, pid: number): Membership => membershipIn(units, { scope, pid }),
    sessionIdOfPid: (pid: number): Promise<string | undefined> => Promise.resolve(sessions.get(pid)),
    hasTranscript: (sessionId: string): Promise<boolean> =>
      Promise.resolve(transcripts.get(sessionId) ?? true),
    releaseScope: (scope: string): Promise<void> => {
      releasedScopes.push(scope);
      return Promise.resolve();
    },
    deadline: deadline.promise,
    heldLook: () => heldLooks?.promise,
  };
}

/** The caller's end of the launcher's standard input: what it sends comes out in order, until it closes. */
function callerEnd(): {
  send(text: string): void;
  close(): void;
  input(): AsyncIterable<Uint8Array>;
  isReading(): boolean;
} {
  const encoder = new TextEncoder();
  const opened = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const stream = new ReadableStream<Uint8Array>({
    start: (controller: ReadableStreamDefaultController<Uint8Array>): void => opened.resolve(controller),
  });
  return {
    send: (text: string): void => {
      void opened.promise
        .then((controller) => controller.enqueue(encoder.encode(text)))
        .catch((error: unknown) => {
          reportError(error);
        });
    },
    close: (): void => {
      void opened.promise
        .then((controller) => controller.close())
        .catch((error: unknown) => {
          reportError(error);
        });
    },
    input: (): AsyncIterable<Uint8Array> => stream,
    isReading: (): boolean => stream.locked,
  };
}
/** The launcher's deps over the host's table, with `env` as its caller gave it; `lines` holds what it says. */
function hostDeps(env: Readonly<Record<string, string>>): {
  readonly host: Host;
  readonly deps: PipeRunDeps;
  readonly lines: string[];
} {
  const lines: string[] = [];
  const table = processTable();
  const deps: PipeRunDeps = {
    env,
    cwd: "/home/user/project",
    err: (line: string): void => {
      lines.push(line);
    },
    connect: connectToStandIn,
    start: table.start,
    callerInput: table.callerInput,
    timer: SYSTEM_TIMER,
    resolve: (command: string) => command,
    nameFor: () => Promise.reject(new Error("the tests name their seat")),
    self: () => ({ path: "/test/bin/bun", leadingArgs: ["/test/seatd-pipe.ts"] }),
    guardStops: (): void => undefined,
    onSignal: () => (): void => undefined,
    membershipOf: table.membershipOf,
    signals: signalNumbersOf("linux"),
    sessionIdOfPid: table.sessionIdOfPid,
    hasTranscript: table.hasTranscript,
    realPlaceOf: (): undefined => undefined,
    releaseScope: table.releaseScope,
    sleep: (ms: number): Promise<void> => {
      if (ms === ADMIT_DEADLINE_MS) {
        return table.deadline;
      }
      const held = table.heldLook();
      if (ms === SCOPE_POLL_MS && held !== undefined) {
        return held;
      }
      if (ms === EXIT_REPORT_MS) {
        return Bun.sleep(ms);
      }
      return Bun.sleep(SHORT_WAIT_MS);
    },
  };
  return { host: table.host, deps, lines };
}

export type { FakeProcess, Host };

export { hostDeps };
