import type { DesktopBridge } from "./pipe-desktop.port.ts";
import type { RelaySink } from "./pipe-relay.types.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";

/*
 * Claude Desktop's side of a pipe seat in `seatd-pipe`'s tests: the launcher started with Desktop's session named and
 * its standard output read as Desktop reads it, and each program's own input and output, which the test reads and
 * writes lines on.
 */

/**
 * A relayed process's input, which the test reads as text, until it closes and every later write to it fails; none
 * for a process with the launcher's own.
 */
function inputOf(isRelayed: boolean | undefined): {
  readonly input: RelaySink | undefined;
  readonly read: string[] | undefined;
  close(): void;
} {
  if (isRelayed !== true) {
    return { input: undefined, read: undefined, close: (): void => undefined };
  }
  const decoder = new TextDecoder();
  const read: string[] = [];
  let isClosed = false;
  const input: RelaySink = {
    write: (bytes: Uint8Array): void => {
      if (isClosed) {
        throw new Error("EPIPE: the program's input is closed");
      }
      read.push(decoder.decode(bytes));
    },
    end: (): void => undefined,
  };
  return {
    input,
    read,
    close: (): void => {
      isClosed = true;
    },
  };
}

/** A relayed process's output, which the test writes lines on and its end closes; none for a process with the launcher's own. */
function outputOf(isRelayed: boolean | undefined): {
  readonly output: AsyncIterable<Uint8Array> | undefined;
  say(line: string): void;
  close(): void;
} {
  if (isRelayed !== true) {
    return { output: undefined, say: (): void => undefined, close: (): void => undefined };
  }
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const output = new ReadableStream<Uint8Array>({
    start: (started: ReadableStreamDefaultController<Uint8Array>): void => {
      controller = started;
    },
  });
  let isClosed = false;
  return {
    output,
    say: (line: string): void => controller?.enqueue(encoder.encode(`${line}\n`)),
    close: (): void => {
      if (!isClosed) {
        isClosed = true;
        controller?.close();
      }
    },
  };
}

/** Where Claude Desktop names the Code session it starts a launcher for. */
const HOST_SESSION_VARIABLE = "CLAUDE_CODE_HOST_SESSION_ID";

/** The launcher's deps as Desktop starts it, its session named, and its standard output as Desktop reads it. */
function asDesktop(
  deps: PipeRunDeps,
  options: { readonly session: string; readonly bridge: DesktopBridge },
): { readonly deps: PipeRunDeps; seen(): readonly string[] } {
  const decoder = new TextDecoder();
  const written: string[] = [];
  return {
    deps: {
      ...deps,
      env: { ...deps.env, [HOST_SESSION_VARIABLE]: options.session },
      desktop: {
        ...options.bridge,
        write: (bytes: Uint8Array): void => {
          written.push(decoder.decode(bytes, { stream: true }));
        },
      },
    },
    seen: (): readonly string[] =>
      written
        .join("")
        .split("\n")
        .filter((line) => line.length > 0),
  };
}

export { asDesktop, inputOf, outputOf };
