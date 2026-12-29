import type { Membership } from "@seatd/host/containment-membership.port";
import { signalNumbersOf } from "@seatd/host/signal-numbers";
import type { LiveSessionRecord } from "../acp/acp-session-lookup.types.ts";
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
const CALLER_UNIT = "app-desktop.scope";
const SHORT_WAIT_MS = 1;

interface FakeProcess {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly pid: number;
  readonly read: string[] | undefined;
  readonly signals: string[];
  say(line: string): void;
  moveTo(unit: string): void;
  unreadable(): void;
  closeInput(): void;
  end(exit: ChildExit): void;
}

interface Host {
  readonly started: FakeProcess[];
  send(text: string): void;
  close(): void;
  isReadingCaller(): boolean;
  passDeadline(): void;
  holdLooks(): void;
  releaseLooks(): void;
  onStart(each: (process: FakeProcess, index: number) => void): void;
  onSignal(each: (process: FakeProcess, signal: string) => void): void;
  setSessionId(pid: number, sessionId: string): void;
  setSessionCwd(pid: number, cwd: string): void;
  setHasTranscript(sessionId: string, hasTranscript: boolean): void;
  readonly releasedScopes: string[];
}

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
    readonly sessionCwds: Map<number, string>;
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
      state.sessionCwds.delete(pid);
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

function processTable(): {
  readonly host: Host;
  start(argv: readonly string[], options: StartOptions): PipeChild;
  callerInput(): AsyncIterable<Uint8Array>;
  membershipOf(scope: string, pid: number): Membership;
  sessionRecordOfPid(pid: number): Promise<LiveSessionRecord | undefined>;
  hasTranscript(sessionId: string): Promise<boolean>;
  releaseScope(scope: string): Promise<void>;
  readonly deadline: Promise<void>;
  heldLook(): Promise<void> | undefined;
} {
  const started: FakeProcess[] = [];
  const units = new Map<number, string | undefined>();
  const sessions = new Map<number, string>();
  const sessionCwds = new Map<number, string>();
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
    setSessionCwd: (pid: number, cwd: string): void => {
      sessionCwds.set(pid, cwd);
    },
    setHasTranscript: (sessionId: string, hasTranscript: boolean): void => {
      transcripts.set(sessionId, hasTranscript);
    },
  };
  return {
    host,
    start: (argv: readonly string[], options: StartOptions): PipeChild =>
      makeFakeProcess({ started, units, sessions, sessionCwds, hooks }, argv, options),
    callerInput: caller.input,
    membershipOf: (scope: string, pid: number): Membership => membershipIn(units, { scope, pid }),
    sessionRecordOfPid: (pid: number): Promise<LiveSessionRecord | undefined> => {
      const sessionId = sessions.get(pid);
      if (sessionId === undefined) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve({ sessionId, cwd: sessionCwds.get(pid) });
    },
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
    sessionRecordOfPid: table.sessionRecordOfPid,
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
