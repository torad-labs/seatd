import type { ProcessEvents } from "@seatd/host/process-events.port";
import { PipeLineFramer } from "@seatd/protocol/pipe-line-framer";
import type {
  PipeOutputFrameBody,
  PipeProcessCoverage,
  PipeStreamV2Descriptor,
} from "@seatd/protocol/pipe-stream-v2.types";
import {
  createExitPatience,
  type ExitPatience,
  hasForwardedEnough,
  readPatiently,
} from "../pipe/pipe-exit-patience.service.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "../pipe/pipe-open-turn.service.ts";
import type { ChildExit, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import {
  createDrainTrigger,
  type DrainTrigger,
  type TimeoutOutcome,
} from "../pipe/pipe-stream-drain.service.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { observeProcesses } from "../processes/observe-processes.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";

/*
 * Per-child Pipe Stream v2 capture: frames stdout and stderr losslessly via `PipeLineFramer`,
 * flushes unfinished prompts after `quietFlushMs` and on exit, tracks descriptor settling on the
 * durable `PipeJournal`, and records explicit `gap` frames if a lingering descendant forces a cut.
 */

interface CapturedV2Process {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly command: string;
  readonly cwd: string;
}

interface StreamV2CaptureRun {
  readonly journal: PipeJournal;
  readonly signals: PipeRunDeps["signals"];
  readonly pending: Set<ChildV2Capture>;
  readonly timer: PipeTimer;
  readonly quietFlushMs: number;
  readonly parentPid: number | null;
  readonly coverage?: PipeProcessCoverage;
  readonly processes?: PipeRunDeps["processes"];
  readonly processEvents?: Promise<ProcessEvents | undefined> | undefined;
  generation: number;
}

type OutputReader = ReadableStreamDefaultReader<Uint8Array>;
type OutputRead = Awaited<ReturnType<OutputReader["read"]>>;
const ENDED: IteratorResult<Uint8Array> = { done: true, value: undefined };
/** A single Bun read can contain several MiB. Yield to the forwarding sink between bounded journal writes. */
const FORWARD_BYTES = 65_536;

class ChildV2Capture {
  readonly #run: StreamV2CaptureRun;
  readonly #child: number;
  readonly #pid: number;
  readonly #endObservation: ReturnType<typeof observeProcesses>;
  readonly #command: string;
  readonly #cwd: string;
  readonly #readers = new Map<PipeStreamV2Descriptor, OutputReader>();
  readonly #remaining = new Map<PipeStreamV2Descriptor, Uint8Array>();
  readonly #framers = new Map<PipeStreamV2Descriptor, PipeLineFramer>();
  readonly #patience = new Map<PipeStreamV2Descriptor, ExitPatience>();
  readonly #death: DrainTrigger = createDrainTrigger();
  readonly #finished = Promise.withResolvers<void>();
  readonly #isStdoutRelayed: boolean;
  #exit: ChildExit | undefined;
  #isSettled = false;

  constructor(run: StreamV2CaptureRun, proc: CapturedV2Process, isStdoutRelayed: boolean) {
    this.#run = run;
    this.#pid = proc.pid;
    this.#command = proc.command;
    this.#cwd = proc.cwd;
    this.#isStdoutRelayed = isStdoutRelayed;
    run.generation += 1;
    this.#child = run.generation;
    run.pending.add(this);
    this.#endObservation = observeProcesses({ ...run, generation: this.#child }, proc.pid);
    this.#initDescriptor("stdout", proc.stdout, !isStdoutRelayed);
    this.#initDescriptor("stderr", proc.stderr, true);
    run.journal.append(
      {
        kind: "process",
        event: "started",
        pid: proc.pid,
        parentPid: run.parentPid,
        command: proc.command,
        cwd: proc.cwd,
        coverage: run.coverage ?? "partial",
      },
      { child: this.#child, at: run.timer.now() },
    );
  }

  #initDescriptor(
    descriptor: PipeStreamV2Descriptor,
    stream: ReadableStream<Uint8Array>,
    hasPatience: boolean,
  ): void {
    this.#run.journal.descriptorOpened();
    this.#readers.set(descriptor, stream.getReader());
    if (hasPatience) {
      this.#patience.set(descriptor, createExitPatience());
    }
    const framer = new PipeLineFramer({
      descriptor,
      timer: this.#run.timer,
      quietFlushMs: this.#run.quietFlushMs,
      onFrame: (body: PipeOutputFrameBody): void => {
        this.#run.journal.append(body, { child: this.#child, at: this.#run.timer.now() });
      },
    });
    this.#framers.set(descriptor, framer);
  }

  #finishDescriptor(descriptor: PipeStreamV2Descriptor): void {
    if (!this.#readers.delete(descriptor)) {
      return;
    }
    this.#framers.get(descriptor)?.close();
    this.#framers.delete(descriptor);
    this.#run.journal.descriptorSettled();
    this.#settle();
  }

  #cutDescriptor(
    descriptor: PipeStreamV2Descriptor,
    reason: "drain-timeout" | "post-exit-limit" | "stream-incomplete",
  ): void {
    const reader = this.#readers.get(descriptor);
    if (reader === undefined) {
      return;
    }
    this.#framers.get(descriptor)?.close();
    this.#framers.delete(descriptor);
    this.#readers.delete(descriptor);
    this.#remaining.delete(descriptor);
    this.#run.journal.append(
      { kind: "gap", reason, stream: descriptor, detail: `capture of ${descriptor} was cut` },
      { child: this.#child, at: this.#run.timer.now() },
    );
    this.#run.journal.descriptorSettled();
    void reader.cancel().catch((error: unknown) => {
      if (error instanceof Error) {
        process.stderr.write("seatd-pipe: could not cancel a child v2 output reader\n");
      }
    });
    this.#settle();
  }

  #settle(): void {
    if (this.#exit === undefined || this.#readers.size > 0 || this.#isSettled) {
      return;
    }
    this.#isSettled = true;
    this.#recordEnd(this.#exit).catch(this.#finished.reject);
  }

  /** The program's end comes after all that is told of what it started. */
  async #recordEnd({ code, signal }: ChildExit): Promise<void> {
    const use = await this.#endObservation();
    if (this.#run.pending.delete(this)) {
      this.#run.journal.append(
        {
          kind: "process",
          event: "exited",
          pid: this.#pid,
          parentPid: this.#run.parentPid,
          command: this.#command,
          cwd: this.#cwd,
          coverage: this.#run.coverage ?? "partial",
          ...(use !== undefined && { use }),
          code: code ?? null,
          signal: signal ?? null,
        },
        { child: this.#child, at: this.#run.timer.now() },
      );
      this.#finished.resolve();
    }
  }

  died(exit: ChildExit): void {
    this.#exit = exit;
    this.#death.trigger(0);
    for (const framer of this.#framers.values()) {
      framer.flush();
    }
    this.#settle();
  }

  abandonOutput(): void {
    if (this.#isStdoutRelayed) {
      this.#cutDescriptor("stdout", "stream-incomplete");
    }
  }

  incomplete(descriptor: PipeStreamV2Descriptor): void {
    this.#cutDescriptor(descriptor, "stream-incomplete");
  }

  async finish(): Promise<void> {
    if (this.#exit !== undefined) {
      this.abandonOutput();
      await this.#finished.promise;
    }
  }

  async #untilDeath(pending: Promise<OutputRead>): Promise<TimeoutOutcome<OutputRead>> {
    const death = Promise.withResolvers<TimeoutOutcome<OutputRead>>();
    const release = this.#death.listen(() => death.resolve({ kind: "timeout" }));
    try {
      const read = pending.then((value): TimeoutOutcome<OutputRead> => ({ kind: "value", value }));
      return await Promise.race([read, death.promise]);
    } finally {
      release();
    }
  }

  async #read(descriptor: PipeStreamV2Descriptor, reader: OutputReader): Promise<TimeoutOutcome<OutputRead>> {
    const pending = reader.read();
    const patience = this.#patience.get(descriptor);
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

  #forward(descriptor: PipeStreamV2Descriptor, bytes: Uint8Array): IteratorResult<Uint8Array> {
    let chunk = bytes;
    if (bytes.byteLength > FORWARD_BYTES) {
      chunk = bytes.subarray(0, FORWARD_BYTES);
      this.#remaining.set(descriptor, bytes.subarray(FORWARD_BYTES));
    } else {
      this.#remaining.delete(descriptor);
    }
    this.#framers.get(descriptor)?.push(chunk);
    return { done: false, value: chunk };
  }

  async #next(descriptor: PipeStreamV2Descriptor): Promise<IteratorResult<Uint8Array>> {
    // The exit allowance applies to new reads. Finish the bytes already accepted and charged first.
    const remaining = this.#remaining.get(descriptor);
    if (remaining !== undefined) {
      return this.#forward(descriptor, remaining);
    }
    const patience = this.#patience.get(descriptor);
    if (patience !== undefined && hasForwardedEnough(patience)) {
      this.#cutDescriptor(descriptor, "post-exit-limit");
      return ENDED;
    }
    const reader = this.#readers.get(descriptor);
    if (reader === undefined) {
      return ENDED;
    }
    const outcome = await this.#read(descriptor, reader);
    if (outcome.kind === "timeout") {
      this.#cutDescriptor(descriptor, "drain-timeout");
      return ENDED;
    }
    if (!outcome.value.done && this.#readers.has(descriptor)) {
      const chunk = outcome.value.value;
      if (patience !== undefined && this.#exit !== undefined) {
        patience.bytes += chunk.byteLength;
      }
      return this.#forward(descriptor, chunk);
    }
    this.#finishDescriptor(descriptor);
    return ENDED;
  }

  output(descriptor: PipeStreamV2Descriptor): AsyncIterable<Uint8Array> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({
        next: (): Promise<IteratorResult<Uint8Array>> => this.#next(descriptor),
        return: (): Promise<IteratorResult<Uint8Array>> => {
          this.#cutDescriptor(descriptor, "stream-incomplete");
          return Promise.resolve(ENDED);
        },
      }),
    };
  }
}

export type { CapturedV2Process, StreamV2CaptureRun };
export { ChildV2Capture };
