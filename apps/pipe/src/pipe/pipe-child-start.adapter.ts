import { codeOf, messageOf } from "@seatd/protocol/thrown-error";
import {
  closeInheritedChannel,
  INHERITED_CHANNEL,
} from "../adapters/host-files/inherited-channel.adapter.ts";
import type { CapturedProcess } from "./pipe-child-capture.adapter.ts";
import type { PipeTerminal } from "./pipe-options.policy.ts";
import { sinkOf } from "./pipe-process.adapter.ts";
import type { RelaySink } from "./pipe-relay.types.ts";
import { ProgramEnded } from "./pipe-relay-framing.policy.ts";

/*
 * The one place the launcher starts its program, and what the program is given to read and write. By default that is
 * three pipes. A launch that asks for a terminal gets one pseudo-terminal the launcher holds instead, as a program
 * that draws a screen or asks whether it is talking to a person needs. Either way the rest of the launcher sees the
 * same three things: a process, what it writes, and somewhere to write to it. So the journal, the relay, the
 * adapters and every subscriber are the same for both, and a terminal adds no second path beside the pipe.
 *
 * On a terminal the program's output and errors are one stream, as they are on any terminal: it is given as the
 * program's stdout, and its stderr ends at once, empty. What is written to the program goes in as typed keys. The
 * bytes are the terminal's own: the launcher reads no screen and answers no query. An adapter that wants a screen
 * makes one from them.
 */

/** What runs a file the system would not start as it is: the system's shell, as a shell starts such a file. */
const SHELL = "/bin/sh";
/** The variable a program reads its terminal's kind from. */
const TERM = "TERM";
/** The terminal kind a program is told it has when its launch names none. */
const TERMINAL_NAME = "xterm-256color";
/** Ctrl-D, the key a terminal that takes whole lines reads as the end of its input. */
const CTRL_D = 0x04;
const END_OF_INPUT = Uint8Array.of(CTRL_D);

interface ChildStart {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The terminal the launcher holds for the program; none for a program on the launcher's pipes. */
  readonly terminal: PipeTerminal | undefined;
  /** Whether the program reads from the launcher. One that does not has no input, as from `/dev/null`. */
  readonly hasInput?: boolean;
  /** Whether the program gets the channel the launcher was started with, as the same descriptor. */
  readonly hasChannel?: boolean;
}

/** A started program as the launcher's capture, relay and supervisor take it, whatever it was started on. */
interface StartedChild {
  readonly child: Bun.Subprocess;
  readonly captured: CapturedProcess;
  readonly input: RelaySink;
}

/** The input of a program that was given none: nothing goes in, and there is nothing to close. */
const NO_INPUT: RelaySink = {
  write: (): void => {
    throw new ProgramEnded("the program was given no input");
  },
  end: (): void => undefined,
};

function onPipes(argv: readonly string[], start: ChildStart): StartedChild {
  const place = { cwd: start.cwd, env: { ...start.env } };
  const channel: number[] = [];
  if (start.hasChannel === true) {
    channel.push(INHERITED_CHANNEL);
  }
  if (start.hasInput === false) {
    const reader = Bun.spawn([...argv], { ...place, stdio: ["ignore", "pipe", "pipe", ...channel] });
    return { child: reader, captured: reader, input: NO_INPUT };
  }
  const child = Bun.spawn([...argv], { ...place, stdio: ["pipe", "pipe", "pipe", ...channel] });
  return { child, captured: child, input: sinkOf(child) };
}

/** The terminal's bytes as the stream the capture reads, ended by the terminal's own end or by whoever stops reading. */
interface TerminalOutput {
  readonly stream: ReadableStream<Uint8Array>;
  take(chunk: Uint8Array): void;
  end(): void;
}

function terminalOutput(hangUp: () => void): TerminalOutput {
  let isOver = false;
  let reading: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller: ReadableStreamDefaultController<Uint8Array>): void => {
      reading = controller;
    },
    // The capture gave up on a descendant that kept the terminal open after the program ended: it is hung up, as a
    // closed terminal window hangs up what still runs in it.
    cancel: (): void => {
      isOver = true;
      hangUp();
    },
  });
  return {
    stream,
    take: (chunk: Uint8Array): void => {
      if (!isOver) {
        reading?.enqueue(chunk);
      }
    },
    end: (): void => {
      if (!isOver) {
        isOver = true;
        reading?.close();
      }
      hangUp();
    },
  };
}

function hasEnded(child: Bun.Subprocess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Where keys for the program are typed. The end of the caller's input goes in as Ctrl-D, once: a terminal has no
 * other way to say that nothing more will be typed. A program reading lines takes it as the end of its input, and a
 * program reading keys takes it as that key.
 */
function terminalInput(child: Bun.Subprocess, terminal: Bun.Terminal): RelaySink {
  let isEnded = false;
  const type = (bytes: Uint8Array): void => {
    if (terminal.closed || hasEnded(child)) {
      throw new ProgramEnded("the program has ended");
    }
    if (isEnded) {
      throw new Error("the program's input has ended");
    }
    terminal.write(bytes);
  };
  return {
    // The terminal takes every byte at once and keeps what the program has not read yet, so nothing is awaited.
    write: type,
    end: (): void => {
      if (isEnded || terminal.closed || hasEnded(child)) {
        return;
      }
      isEnded = true;
      terminal.write(END_OF_INPUT);
    },
  };
}

function onTerminal(argv: readonly string[], start: ChildStart, size: PipeTerminal): StartedChild {
  let held: Bun.Terminal | undefined;
  const output = terminalOutput((): void => {
    if (held !== undefined && !held.closed) {
      held.close();
    }
  });
  const name = start.env[TERM] ?? TERMINAL_NAME;
  const child = Bun.spawn({
    cmd: [...argv],
    cwd: start.cwd,
    env: { ...start.env, [TERM]: name },
    terminal: {
      cols: size.cols,
      rows: size.rows,
      name,
      data: (_terminal: Bun.Terminal, chunk: Uint8Array<ArrayBuffer>): void => output.take(chunk),
      exit: (): void => output.end(),
    },
  });
  const { terminal } = child;
  if (terminal === undefined) {
    child.kill("SIGKILL");
    throw new Error(`${argv[0] ?? ""} was started with no terminal, and was ended`);
  }
  held = terminal;
  const captured: CapturedProcess = {
    pid: child.pid,
    stdout: output.stream,
    stderr: new ReadableStream<Uint8Array>({
      start: (controller: ReadableStreamDefaultController<Uint8Array>): void => controller.close(),
    }),
    get exitCode(): number | null {
      return child.exitCode;
    },
    get signalCode(): number | NodeJS.Signals | null {
      return child.signalCode;
    },
  };
  return { child, captured, input: terminalInput(child, terminal) };
}

function started(argv: readonly string[], start: ChildStart): StartedChild {
  if (start.terminal === undefined) {
    return onPipes(argv, start);
  }
  return onTerminal(argv, start, start.terminal);
}

/**
 * Starts the program. A file the system says is no program it can run, a script with no `#!` line, is run by the
 * system's shell, as a shell runs it: the system started nothing, so nothing runs twice.
 */
function startedByEither(argv: readonly string[], start: ChildStart): StartedChild {
  try {
    return started(argv, start);
  } catch (error: unknown) {
    if (codeOf(error) !== "ENOEXEC") {
      throw error;
    }
    try {
      return started([SHELL, ...argv], start);
    } catch (shellError: unknown) {
      throw new Error(`${messageOf(error)}; ${SHELL} did not start it either: ${messageOf(shellError)}`, {
        cause: shellError,
      });
    }
  }
}

/** Starts the program. Its channel is then its own: who is at the other end hears of its end, not the launcher's. */
function startChild(argv: readonly string[], start: ChildStart): StartedChild {
  const child = startedByEither(argv, start);
  if (start.hasChannel === true) {
    closeInheritedChannel();
  }
  return child;
}

export { startChild };
