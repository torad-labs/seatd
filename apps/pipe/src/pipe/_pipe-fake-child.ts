import { outputOf } from "./_pipe-desktop.ts";
import type { RelaySink } from "./pipe-relay.service.ts";
import type { ChildExit, PipeChild } from "./pipe-run.types.ts";

/*
 * A program a pipe seat runs, for its tests: its input kept as lines the test reads, its output written by the test.
 */

const DECODER = new TextDecoder();

interface FakeSpawnedChild {
  readonly child: PipeChild;
  readonly input: RelaySink;
  readonly stdinLines: string[];
  /** Each write the program was handed, finished or held. */
  readonly attempted: string[];
  say(line: string): void;
  exit(code?: number): void;
  /** Lets the writes held back go through. */
  release(): void;
}

function keepLines(stdinLines: string[], text: string): void {
  for (const line of text.split("\n")) {
    if (line.length > 0) {
      stdinLines.push(line);
    }
  }
}

/**
 * A program's input and output. A write of a line holding `failOn` fails, as a write to a closed pipe does; one
 * holding `holdOn` waits until `release`, as one to a program that reads no input does.
 */
function makeFakeChild(
  pid: number,
  options?: { readonly failOn?: string | undefined; readonly holdOn?: string | undefined },
): FakeSpawnedChild {
  const stdinLines: string[] = [];
  const attempted: string[] = [];
  const held = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<ChildExit>();
  const out = outputOf(true);
  const input: RelaySink = {
    write: (bytes: Uint8Array): void | Promise<void> => {
      const text = DECODER.decode(bytes);
      attempted.push(text);
      if (options?.failOn !== undefined && text.includes(options.failOn)) {
        throw new Error("EPIPE: the program closed its input");
      }
      if (options?.holdOn !== undefined && text.includes(options.holdOn)) {
        return held.promise.then(() => keepLines(stdinLines, text));
      }
      keepLines(stdinLines, text);
      return undefined;
    },
    end: (): void => undefined,
  };
  const child: PipeChild = {
    pid,
    input,
    output: out.output,
    exited: exited.promise,
    signal: (): void => {
      out.close();
      exited.resolve({ code: 0, signal: undefined });
    },
  };
  return {
    child,
    input,
    stdinLines,
    attempted,
    release: (): void => held.resolve(),
    say: (line: string): void => out.say(line),
    exit: (code = 0): void => {
      out.close();
      exited.resolve({ code, signal: undefined });
    },
  };
}

export type { FakeSpawnedChild };
export { makeFakeChild };
