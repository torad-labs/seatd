import {
  PIPE_EVENT_CHUNK_BYTES,
  type PipeEventBody,
  type PipeEventStream,
} from "@seatd/protocol/pipe-events";
import {
  createExitPatience,
  type ExitPatience,
  hasForwardedEnough,
  readPatiently,
} from "./pipe-exit-patience.service.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";
import type { RelaySink } from "./pipe-relay.types.ts";
import { ProgramEnded } from "./pipe-relay-framing.policy.ts";
import type { ChildExit, PipeRunDeps } from "./pipe-run.types.ts";
import { createDrainTrigger, type DrainTrigger, type TimeoutOutcome } from "./pipe-stream-drain.service.ts";
import type { PipeTimer } from "./pipe-timer.service.ts";

type Publish = (body: PipeEventBody) => void;
type Output = "stdout" | "stderr";
/** What the capture reads of a child: its pid, its two output pipes, and whether it has ended. A `Bun.Subprocess` is one. */
interface CapturedProcess {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exitCode: number | null;
  readonly signalCode: number | NodeJS.Signals | null;
}
type OutputReader = ReadableStreamDefaultReader<Uint8Array>;
type OutputRead = Awaited<ReturnType<OutputReader["read"]>>;

interface ObservationRun {
  readonly signals: PipeRunDeps["signals"];
  readonly publish: Publish;
  readonly pending: Set<ChildCapture>;
  /** The clock every wait after a child's death is counted on. */
  readonly timer: PipeTimer;
  generation: number;
}

const ENDED: IteratorResult<Uint8Array> = { done: true, value: undefined };

/** Process death is immediate for the supervisor. Observers get a terminal event only after all
 * streams settle. After death each output the launcher itself pumps is followed only as long as
 * `ExitPatience` allows, so a caller that reads late loses nothing, while a descendant that holds a
 * descriptor open, silent or still writing, cannot hold the launcher. */
class ChildCapture {
  readonly #run: ObservationRun;
  readonly #child: number;
  readonly #incomplete = new Set<PipeEventStream>();
  readonly #readers = new Map<Output, OutputReader>();
  /** Only the streams the launcher pumps. A relayed stdout is bounded by the relay that owns it. */
  readonly #patience = new Map<Output, ExitPatience>();
  readonly #death: DrainTrigger = createDrainTrigger();
  readonly #finished = Promise.withResolvers<void>();
  readonly #isStdoutRelayed: boolean;
  readonly #isAlive: () => boolean;
  #exit: ChildExit | undefined;
  #writes = 0;
  #hasInputExpired = false;
  #cancelDeadline: (() => void) | undefined;

  constructor(run: ObservationRun, proc: CapturedProcess, isStdoutRelayed: boolean) {
    this.#isStdoutRelayed = isStdoutRelayed;
    this.#isAlive = (): boolean => proc.exitCode === null && proc.signalCode === null;
    this.#run = run;
    run.generation += 1;
    this.#child = run.generation;
    run.pending.add(this);
    this.#readers.set("stdout", proc.stdout.getReader());
    this.#readers.set("stderr", proc.stderr.getReader());
    this.#patience.set("stderr", createExitPatience());
    if (!isStdoutRelayed) {
      this.#patience.set("stdout", createExitPatience());
    }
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
      this.#cancelDeadline?.();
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

  died(exit: ChildExit): void {
    this.#exit = exit;
    this.#death.trigger(0);
    // Only a stdin write that never completes is given up on by the clock.
    this.#cancelDeadline = this.#run.timer.after(DEFAULT_DRAIN_GRACE_MS, () => {
      if (this.#writes > 0) {
        this.incomplete("stdin");
      }
      this.#hasInputExpired = true;
      this.#settle();
    });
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
   * child exits, and a write then reaches no one, not even a descendant that kept the pipe. A write
   * after the exit, or refused as the child ends, is passed on as it would be unobserved, to fail
   * there, and never reported; one that was still going at the exit is reported as incomplete,
   * never as data. */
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
          if (this.#exit === undefined && this.#isAlive()) {
            this.#bytes("stdin", bytes);
          } else {
            this.incomplete("stdin");
          }
        } catch (error) {
          if (!(error instanceof ProgramEnded)) {
            this.incomplete("stdin");
          }
          throw error;
        } finally {
          this.#writes -= 1;
          this.#settle();
        }
      },
      end: (): void | Promise<void> => sink.end(),
    };
  }

  /** The read, or the child's death if that comes first. */
  async #untilDeath(pending: Promise<OutputRead>): Promise<TimeoutOutcome<OutputRead>> {
    const death = Promise.withResolvers<TimeoutOutcome<OutputRead>>();
    const release = this.#death.listen(() => {
      death.resolve({ kind: "timeout" });
    });
    try {
      const read = pending.then((value): TimeoutOutcome<OutputRead> => ({ kind: "value", value }));
      return await Promise.race([read, death.promise]);
    } finally {
      release();
    }
  }

  async #read(stream: Output, reader: OutputReader): Promise<TimeoutOutcome<OutputRead>> {
    const pending = reader.read();
    const patience = this.#patience.get(stream);
    if (patience === undefined) {
      return { kind: "value", value: await pending };
    }
    const alive = await this.#untilDeath(pending);
    if (alive.kind === "value") {
      return alive;
    }
    return await readPatiently(pending, patience, {
      graceMs: DEFAULT_DRAIN_GRACE_MS,
      timer: this.#run.timer,
    });
  }

  async #next(stream: Output): Promise<IteratorResult<Uint8Array>> {
    const patience = this.#patience.get(stream);
    if (patience !== undefined && hasForwardedEnough(patience)) {
      this.#cancel(stream);
    }
    const reader = this.#readers.get(stream);
    if (reader === undefined) {
      return ENDED;
    }
    const outcome = await this.#read(stream, reader);
    if (outcome.kind === "timeout") {
      this.#cancel(stream);
      return ENDED;
    }
    if (!outcome.value.done && this.#readers.has(stream)) {
      this.#bytes(stream, outcome.value.value);
      if (patience !== undefined && this.#exit !== undefined) {
        patience.bytes += outcome.value.value.byteLength;
      }
      return { done: false, value: outcome.value.value };
    }
    this.#readers.delete(stream);
    this.#settle();
    return ENDED;
  }

  /** No second reader races the Desktop relay. */
  output(stream: Output): AsyncIterable<Uint8Array> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
        next: (): Promise<IteratorResult<Uint8Array>> => this.#next(stream),
        return: (): Promise<IteratorResult<Uint8Array>> => {
          this.#cancel(stream);
          return Promise.resolve(ENDED);
        },
      }),
    };
  }
}

export type { CapturedProcess, ObservationRun };
export { ChildCapture };
