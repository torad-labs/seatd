import type { CapturedProcess } from "./pipe-child-capture.adapter.ts";

/*
 * A child's two output pipes and its end, for the tests of what the launcher does with them: the test writes and
 * closes each pipe as the child and its descendants would. Nothing else of a process is in it.
 */

const ENCODER = new TextEncoder();
const FAKE_PID = 4242;

/** One of the child's output pipes, as the test writes it. */
interface FakePipe {
  write(text: string): void;
  /** Every holder of the pipe's write end has let go: the reader's next read finds the end. */
  close(): void;
  /** The pipe breaks: the reader's pending and next reads fail with `reason`. */
  fail(reason: Error): void;
}

interface FakeCapturedChild {
  readonly process: CapturedProcess;
  readonly stdout: FakePipe;
  readonly stderr: FakePipe;
}

function pipeOf(): { readonly stream: ReadableStream<Uint8Array>; readonly pipe: FakePipe } {
  const held: { controller?: ReadableStreamDefaultController<Uint8Array> } = {};
  const stream = new ReadableStream<Uint8Array>({
    start: (controller: ReadableStreamDefaultController<Uint8Array>): void => {
      held.controller = controller;
    },
  });
  return {
    stream,
    pipe: {
      write: (text: string): void => held.controller?.enqueue(ENCODER.encode(text)),
      close: (): void => held.controller?.close(),
      fail: (reason: Error): void => held.controller?.error(reason),
    },
  };
}

function fakeCapturedChild(): FakeCapturedChild {
  const out = pipeOf();
  const err = pipeOf();
  return {
    process: {
      pid: FAKE_PID,
      stdout: out.stream,
      stderr: err.stream,
      exitCode: null,
      signalCode: null,
    },
    stdout: out.pipe,
    stderr: err.pipe,
  };
}

export type { FakeCapturedChild, FakePipe };
export { fakeCapturedChild };
