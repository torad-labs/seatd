import {
  PIPE_EVENT_CHUNK_BYTES,
  type PipeEvent,
  type PipeEventBody,
  type PipeEventStream,
} from "@seatd/protocol/pipe-events";
import { openPipeEventServer } from "../adapters/host-files/pipe-events.adapter.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";
import { childOf, sinkOf, writeStdoutWithBackpressure } from "./pipe-process.adapter.ts";
import type { RelaySink } from "./pipe-relay.types.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "./pipe-run.types.ts";
import { createDrainTrigger, type DrainTrigger, readStreamWithDrain } from "./pipe-stream-drain.service.ts";

interface PipeObservation {
  readonly start: PipeRunDeps["start"];
  close(code: number | undefined): Promise<void>;
}

type Publish = (body: PipeEventBody) => void;
type Output = "stdout" | "stderr";
type PipedProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

interface ObservationRun {
  readonly signals: PipeRunDeps["signals"];
  readonly publish: Publish;
  readonly pending: Set<ChildCapture>;
  generation: number;
}

/** Process death is immediate for the supervisor. Observers get a terminal event only after all
 * streams settle. After death each output the launcher pumps is followed until it ends, or until
 * the launcher has waited the grace period in total for more of it. Delivering to the caller is not
 * waiting, so a caller that reads late loses nothing, while a descendant that holds a descriptor
 * open, silent or still writing, cannot hold the launcher. */
class ChildCapture {
  readonly drain: DrainTrigger = createDrainTrigger();
  readonly #run: ObservationRun;
  readonly #child: number;
  readonly #incomplete = new Set<PipeEventStream>();
  readonly #readers = new Map<Output, ReadableStreamDefaultReader<Uint8Array>>();
  readonly #finished = Promise.withResolvers<void>();
  readonly #isStdoutRelayed: boolean;
  #exit: ChildExit | undefined;
  readonly #waited = new Map<Output, number>();
  #diedAt: number | undefined;
  #writes = 0;
  #hasInputExpired = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(run: ObservationRun, proc: PipedProcess, isStdoutRelayed: boolean) {
    this.#isStdoutRelayed = isStdoutRelayed;
    this.#run = run;
    run.generation += 1;
    this.#child = run.generation;
    run.pending.add(this);
    this.#readers.set("stdout", proc.stdout.getReader());
    this.#readers.set("stderr", proc.stderr.getReader());
    run.publish({ kind: "started", child: this.#child, pid: proc.pid });
  }

  #bytes(stream: PipeEventStream, bytes: Uint8Array): void {
    if (!this.#run.pending.has(this)) {
      return;
    }
    for (let offset = 0; offset < bytes.length; offset += PIPE_EVENT_CHUNK_BYTES) {
      const base64 = bytes.subarray(offset, offset + PIPE_EVENT_CHUNK_BYTES).toBase64();
      this.#run.publish({ kind: "data", child: this.#child, stream, base64 });
    }
  }

  incomplete(stream: PipeEventStream): void {
    if (this.#run.pending.has(this) && !this.#incomplete.has(stream)) {
      this.#incomplete.add(stream);
      this.#run.publish({ kind: "incomplete", child: this.#child, stream });
    }
  }

  #settle(): void {
    const isWriting = this.#writes > 0 && !this.#hasInputExpired;
    if (this.#exit === undefined || this.#readers.size > 0 || isWriting) {
      return;
    }
    if (this.#run.pending.delete(this)) {
      clearTimeout(this.#timer);
      const { code, signal } = this.#exit;
      this.#run.publish({ kind: "exited", child: this.#child, code: code ?? null, signal: signal ?? null });
      this.#finished.resolve();
    }
  }

  #cancel(stream: Output): void {
    const reader = this.#readers.get(stream);
    if (reader !== undefined) {
      this.incomplete(stream);
      this.#readers.delete(stream);
      void reader.cancel().catch((error: unknown) => {
        if (error instanceof Error) {
          process.stderr.write("seatd-pipe: could not close a child output pipe\n");
        }
      });
      this.#settle();
    }
  }

  /** Nobody else bounds how long a stream the launcher itself pumps is followed after death. */
  #hasWaitedEnough(stream: Output): boolean {
    const isPumped = stream === "stderr" || !this.#isStdoutRelayed;
    return isPumped && (this.#waited.get(stream) ?? 0) >= DEFAULT_DRAIN_GRACE_MS;
  }

  #countWait(stream: Output, started: number): void {
    if (this.#diedAt !== undefined) {
      const waited = performance.now() - Math.max(started, this.#diedAt);
      this.#waited.set(stream, (this.#waited.get(stream) ?? 0) + waited);
    }
  }

  died(exit: ChildExit): void {
    this.#exit = exit;
    this.#diedAt = performance.now();
    // A read that stays idle is given up on. A write to the caller that is still going is never cut.
    this.drain.trigger(DEFAULT_DRAIN_GRACE_MS);
    this.#timer = setTimeout(() => {
      if (this.#writes > 0) {
        this.incomplete("stdin");
      }
      this.#hasInputExpired = true;
      this.#settle();
    }, DEFAULT_DRAIN_GRACE_MS);
    this.#settle();
  }

  abandonOutput(): void {
    if (this.#isStdoutRelayed) {
      this.#cancel("stdout");
    }
  }

  async finish(): Promise<void> {
    if (this.#exit !== undefined) {
      // The caller is done draining its own reader, or never attached one (e.g. a failed scope).
      this.abandonOutput();
      await this.#finished.promise;
    }
  }

  /** Observe actual writes, including injections and replay. Bun closes a child's stdin when the
   * child exits, and a later write then resolves without reaching anyone, not even a descendant that
   * kept the pipe. It is passed on as it would be unobserved, and never reported as data. */
  input(sink: RelaySink): RelaySink {
    return {
      write: async (bytes: Uint8Array): Promise<void> => {
        if (this.#exit !== undefined) {
          await sink.write(bytes);
          return;
        }
        this.#writes += 1;
        try {
          await sink.write(bytes);
          this.#bytes("stdin", bytes);
        } catch (error) {
          this.incomplete("stdin");
          throw error;
        } finally {
          this.#writes -= 1;
          this.#settle();
        }
      },
      end: (): void | Promise<void> => sink.end(),
    };
  }

  /** No second reader races the Desktop relay. */
  output(stream: Output): AsyncIterable<Uint8Array> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          if (this.#hasWaitedEnough(stream)) {
            this.#cancel(stream);
          }
          const reader = this.#readers.get(stream);
          if (reader !== undefined) {
            const started = performance.now();
            const read = await reader.read();
            this.#countWait(stream, started);
            if (!read.done && this.#readers.has(stream)) {
              this.#bytes(stream, read.value);
              return { done: false, value: read.value };
            }
            this.#readers.delete(stream);
            this.#settle();
          }
          return { done: true, value: undefined };
        },
        return: (): Promise<IteratorResult<Uint8Array>> => {
          this.#cancel(stream);
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
  }
}

/** Pump only the streams the launcher normally inherits. The owner of the descriptor closes it. */
async function copyInput(input: RelaySink): Promise<void> {
  await readStreamWithDrain(process.stdin, {
    onChunk: async (chunk: Uint8Array): Promise<void> => {
      await input.write(chunk);
    },
  });
  await input.end();
}

function forward(capture: ChildCapture, stream: PipeEventStream, copying: Promise<void>): void {
  void copying.catch((error: unknown) => {
    capture.incomplete(stream);
    if (error instanceof Error && stream === "stdout") {
      process.stderr.write(`seatd-pipe: could not forward ${stream}\n`);
    }
  });
}

function observeChild(
  run: ObservationRun,
  argv: readonly string[],
  options: Parameters<PipeRunDeps["start"]>[1],
): PipeChild {
  const proc = Bun.spawn({
    cmd: [...argv],
    cwd: options.cwd,
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const capture = new ChildCapture(run, proc, options.isStdoutRelayed === true);
  const input = capture.input(sinkOf(proc.stdin));
  if (options.isRelayed !== true) {
    forward(capture, "stdin", copyInput(input));
  }
  const stderr = readStreamWithDrain(capture.output("stderr"), {
    drain: capture.drain,
    onChunk: async (chunk: Uint8Array): Promise<void> => {
      await Bun.write(Bun.stderr, chunk);
    },
  });
  forward(capture, "stderr", stderr);
  let output: AsyncIterable<Uint8Array> | undefined = capture.output("stdout");
  if (options.isStdoutRelayed !== true) {
    const copying = readStreamWithDrain(output, {
      drain: capture.drain,
      onChunk: writeStdoutWithBackpressure,
    });
    forward(capture, "stdout", copying);
    output = undefined;
  }
  const wrapped = childOf(proc, { input, output, signals: run.signals });
  const exited = wrapped.exited.then((result): ChildExit => {
    capture.died(result);
    return result;
  });
  return { ...wrapped, exited, abandonOutput: (): void => capture.abandonOutput() };
}

/** One identity and sequence space per launcher, one child number per actual spawn, including swaps. */
function openPipeObservation(directory: string, signals: PipeRunDeps["signals"]): PipeObservation {
  const server = openPipeEventServer(directory);
  const run = crypto.randomUUID();
  let seq = 0;
  let isClosed = false;
  const publish = (body: PipeEventBody): void => {
    if (!isClosed) {
      seq += 1;
      const event: PipeEvent = { v: 1, run, seq, at: Date.now(), ...body };
      server.publish(`${JSON.stringify(event)}\n`);
    }
  };
  const state: ObservationRun = { signals, publish, pending: new Set(), generation: 0 };
  return {
    start: (argv: readonly string[], options: Parameters<PipeRunDeps["start"]>[1]): PipeChild =>
      observeChild(state, argv, options),
    async close(code: number | undefined): Promise<void> {
      if (isClosed) {
        return;
      }
      await Promise.all([...state.pending].map((capture) => capture.finish()));
      if (code !== undefined && state.pending.size === 0) {
        publish({ kind: "closed", code });
      }
      isClosed = true;
      server.close();
      await server.drained;
    },
  };
}

export { openPipeObservation };
