import { messageOf } from "@seatd/protocol/thrown-error";
import {
  createExitPatience,
  type ExitPatience,
  hasForwardedEnough,
  readPatiently,
} from "./pipe-exit-patience.service.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";
import type { RelaySink } from "./pipe-relay.types.ts";
import { ProgramEnded } from "./pipe-relay-framing.policy.ts";
import type { ChildExit } from "./pipe-run.types.ts";
import type { ByteRead, OutputReader } from "./pipe-stream.types.ts";
import { createDrainTrigger, type DrainTrigger } from "./pipe-stream-drain.service.ts";
import type { PipeTimer, TimeoutOutcome } from "./pipe-timer.service.ts";

type Output = "stdout" | "stderr";
type OutputCut = "drain-timeout" | "post-exit-limit" | "stream-incomplete";

/** A child has one reader per output and one writer. Subscribers never take ownership of a pipe. */
interface ChildSubscriber {
  input?(bytes: Uint8Array): void;
  incompleteInput(detail?: string): void;
  output(stream: Output, bytes: Uint8Array): void;
  endOutput(stream: Output, cut?: OutputCut): void;
  /** The process ended. There can still be bytes to read. */
  died?(): void;
  /** All its pipes have settled. */
  exited(exit: ChildExit): void | Promise<void>;
}

/** What the capture reads of a child: its pid, its two output pipes, and whether it has ended. A `Bun.Subprocess` is one. */
interface CapturedProcess {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exitCode: number | null;
  readonly signalCode: number | NodeJS.Signals | null;
}

interface ObservationRun {
  readonly pending: Set<ChildCapture>;
  readonly timer: PipeTimer;
  /** Whether each output is read until it ends, whoever holds it. The launcher then ends no sooner than the last. */
  readonly isReadToEnd?: boolean;
}

const ENDED: IteratorResult<Uint8Array> = { done: true, value: undefined };
/** Yield between bounded writes on a large read, at a whole number of both v1 chunks (12 KiB) and v2 frames (16 KiB). */
const FORWARD_BYTES = 49_152;

/** Process death is immediate for the supervisor. Observers get a terminal event only after all
 * streams settle. After death each output the launcher itself pumps is followed only as long as
 * `ExitPatience` allows, so a caller that reads late loses nothing, while a descendant that holds a
 * descriptor open, silent or still writing, cannot hold the launcher. */
class ChildCapture {
  readonly #run: ObservationRun;
  readonly #subscribers: readonly ChildSubscriber[];
  readonly #observesInput: boolean;
  readonly #remaining = new Map<Output, Uint8Array>();
  readonly #readers = new Map<Output, OutputReader>();
  /** The streams the launcher pumps and may give up on. A relayed stdout is bounded by the relay that owns it. */
  readonly #patience = new Map<Output, ExitPatience>();
  readonly #death: DrainTrigger = createDrainTrigger();
  readonly #finished = Promise.withResolvers<{ error: unknown } | undefined>();
  readonly #isStdoutRelayed: boolean;
  readonly #isAlive: () => boolean;
  #exit: ChildExit | undefined;
  #writes = 0;
  #hasInputExpired = false;
  #state: "open" | "input-incomplete" | "settled" = "open";
  #cancelDeadline: (() => void) | undefined;

  constructor(
    run: ObservationRun,
    proc: CapturedProcess,
    isStdoutRelayed: boolean,
    subscribers: readonly ChildSubscriber[],
  ) {
    this.#isStdoutRelayed = isStdoutRelayed;
    this.#isAlive = (): boolean => proc.exitCode === null && proc.signalCode === null;
    this.#run = run;
    this.#subscribers = subscribers;
    this.#observesInput = subscribers.some((subscriber) => subscriber.input !== undefined);
    run.pending.add(this);
    this.#readers.set("stdout", proc.stdout.getReader());
    this.#readers.set("stderr", proc.stderr.getReader());
    if (run.isReadToEnd === true) {
      return;
    }
    this.#patience.set("stderr", createExitPatience());
    if (!isStdoutRelayed) {
      this.#patience.set("stdout", createExitPatience());
    }
  }

  incompleteInput(detail?: string): void {
    if (this.#state !== "open") {
      return;
    }
    this.#state = "input-incomplete";
    for (const subscriber of this.#subscribers) {
      subscriber.incompleteInput(detail);
    }
  }

  #settle(): void {
    const exit = this.#exit;
    const isWriting = this.#writes > 0 && !this.#hasInputExpired;
    if (exit === undefined || this.#readers.size > 0 || isWriting || this.#state === "settled") {
      return;
    }
    this.#state = "settled";
    this.#cancelDeadline?.();
    // A journal can still be collecting the child's descendants. Keep a failed ending for finish() to report.
    const endings = this.#subscribers.map((subscriber) => subscriber.exited(exit));
    void Promise.all(endings).then(
      () => {
        this.#run.pending.delete(this);
        this.#finished.resolve(undefined);
      },
      (error: unknown) => this.#finished.resolve({ error }),
    );
  }

  #endOutput(stream: Output, cut?: OutputCut): void {
    const reader = this.#readers.get(stream);
    if (reader === undefined) {
      return;
    }
    this.#readers.delete(stream);
    this.#remaining.delete(stream);
    for (const subscriber of this.#subscribers) {
      subscriber.endOutput(stream, cut);
    }
    if (cut !== undefined) {
      void reader.cancel().catch((error: unknown) => {
        process.stderr.write(`seatd-pipe: could not close a child output pipe: ${messageOf(error)}\n`);
      });
    }
    this.#settle();
  }

  incomplete(stream: Output): void {
    this.#endOutput(stream, "stream-incomplete");
  }

  died(exit: ChildExit): void {
    if (this.#exit !== undefined) {
      return;
    }
    this.#exit = exit;
    this.#death.trigger(0);
    for (const subscriber of this.#subscribers) {
      subscriber.died?.();
    }
    if (this.#observesInput) {
      // Only a stdin write that never completes is given up on by the clock.
      this.#cancelDeadline = this.#run.timer.after(DEFAULT_DRAIN_GRACE_MS, () => {
        if (this.#writes > 0) {
          this.incompleteInput();
        }
        this.#hasInputExpired = true;
        this.#settle();
      });
    }
    this.#settle();
  }

  async finish(): Promise<void> {
    if (this.#exit !== undefined) {
      // The caller is done draining its own reader, or never attached one (e.g. a failed scope).
      if (this.#isStdoutRelayed) {
        this.incomplete("stdout");
      }
      const failure = await this.#finished.promise;
      if (failure !== undefined) {
        throw failure.error;
      }
    }
  }

  /** Observe actual writes, including injections and replay. Bun closes a child's stdin when the
   * child exits, and a write then reaches no one, not even a descendant that kept the pipe. A write
   * after the exit, or refused as the child ends, is passed on as it would be unobserved, to fail
   * there, and never reported; one that was still going at the exit is reported as incomplete,
   * never as data. */
  input(sink: RelaySink): RelaySink {
    if (!this.#observesInput) {
      return sink;
    }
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
            for (const subscriber of this.#subscribers) {
              subscriber.input?.(bytes);
            }
          } else {
            this.incompleteInput();
          }
        } catch (error) {
          if (!(error instanceof ProgramEnded)) {
            this.incompleteInput(messageOf(error));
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

  async #untilDeath(pending: Promise<ByteRead>): Promise<TimeoutOutcome<ByteRead>> {
    const death = Promise.withResolvers<TimeoutOutcome<ByteRead>>();
    const release = this.#death.listen(() => death.resolve({ kind: "timeout" }));
    try {
      const read = pending.then((value): TimeoutOutcome<ByteRead> => ({ kind: "value", value }));
      return await Promise.race([read, death.promise]);
    } finally {
      release();
    }
  }

  async #read(stream: Output, reader: OutputReader): Promise<TimeoutOutcome<ByteRead>> {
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

  #forward(stream: Output, bytes: Uint8Array): IteratorResult<Uint8Array> {
    let chunk = bytes;
    if (bytes.byteLength > FORWARD_BYTES) {
      chunk = bytes.subarray(0, FORWARD_BYTES);
      this.#remaining.set(stream, bytes.subarray(FORWARD_BYTES));
    } else {
      this.#remaining.delete(stream);
    }
    for (const subscriber of this.#subscribers) {
      subscriber.output(stream, chunk);
    }
    return { done: false, value: chunk };
  }

  async #next(stream: Output): Promise<IteratorResult<Uint8Array>> {
    // The exit allowance applies to new reads. Finish the bytes already accepted and charged first.
    const remaining = this.#remaining.get(stream);
    if (remaining !== undefined) {
      return this.#forward(stream, remaining);
    }
    const patience = this.#patience.get(stream);
    if (patience !== undefined && hasForwardedEnough(patience)) {
      this.#endOutput(stream, "post-exit-limit");
      return ENDED;
    }
    const reader = this.#readers.get(stream);
    if (reader === undefined) {
      return ENDED;
    }
    const outcome = await this.#read(stream, reader);
    if (outcome.kind === "timeout") {
      this.#endOutput(stream, "drain-timeout");
      return ENDED;
    }
    if (!outcome.value.done && this.#readers.has(stream)) {
      const chunk = outcome.value.value;
      if (patience !== undefined && this.#exit !== undefined) {
        patience.bytes += chunk.byteLength;
      }
      return this.#forward(stream, chunk);
    }
    this.#endOutput(stream);
    return ENDED;
  }

  output(stream: Output): AsyncIterable<Uint8Array> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
        next: (): Promise<IteratorResult<Uint8Array>> => this.#next(stream),
        return: (): Promise<IteratorResult<Uint8Array>> => {
          this.incomplete(stream);
          return Promise.resolve(ENDED);
        },
      }),
    };
  }
}

export type { CapturedProcess, ChildSubscriber, OutputCut };
export { ChildCapture };
