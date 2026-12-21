import type { PathLease } from "@seatd/host/path-lease.port";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { DEFAULT_QUIET_FLUSH_MS } from "@seatd/protocol/pipe-line-framer";
import { adapterFactFromFrame, factBodyFromAdapterFact } from "@seatd/protocol/pipe-stream-v2";
import type {
  PipeCatalogFrameBody,
  PipeStreamV2Body,
  PipeStreamV2Descriptor,
} from "@seatd/protocol/pipe-stream-v2.types";
import { openPipeJournalFiles } from "../adapters/host-files/pipe-journal-files.adapter.ts";
import { openPipeStreamV2Socket } from "../adapters/host-files/pipe-stream-v2-socket.adapter.ts";
import {
  writeStderrWithBackpressure,
  writeStdoutWithBackpressure,
} from "../pipe/pipe-output-writer.adapter.ts";
import { childOf, sinkOf } from "../pipe/pipe-process.adapter.ts";
import type { RelaySink } from "../pipe/pipe-relay.types.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { readStreamWithDrain } from "../pipe/pipe-stream-drain.service.ts";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";
import { StreamV2ManagedActions } from "./pipe-stream-v2-actions.service.ts";
import { ChildV2Capture, type StreamV2CaptureRun } from "./pipe-stream-v2-capture.adapter.ts";

/*
 * Orchestrates one Pipe Stream v2 session: durable file journal + live Unix socket + managed action ledger +
 * lossless per-descriptor child capture. Leaves Pipe Events v1 (`--events`) untouched and keeps the journal
 * directory discoverable on disk after the launcher exits.
 */

interface PipeStreamV2Options {
  readonly directory: string;
  readonly signals: PipeRunDeps["signals"];
  readonly timer: PipeTimer;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly pathLease: PathLease;
  readonly source?: string;
  readonly seat?: string;
  readonly episode?: string;
  readonly quietFlushMs?: number;
  readonly parentPid?: number | null;
  readonly meter?: { recordTurnEntry(fact: AdapterFact): unknown };
  callerInput?(): AsyncIterable<Uint8Array>;
  onUnhealthy?(reason: string): void;
}

interface PipeStreamV2Session {
  readonly journal: PipeJournal;
  readonly socketPath: string;
  readonly actions: StreamV2ManagedActions;
  readonly start: PipeRunDeps["start"];
  canAdmitInput(): boolean;
  publish(body: PipeStreamV2Body, options?: { readonly child?: number }): boolean;
  publishAdapterFacts(facts: readonly AdapterFact[], options?: { readonly child?: number }): boolean;
  close(exitCode: number | undefined): Promise<void>;
}

const DEFAULT_RAW_CATALOG: PipeCatalogFrameBody = {
  kind: "catalog",
  catalogRev: 1,
  adapter: "raw",
  facts: {},
  actions: {},
  interfaces: ["process@1"],
};

const STDERR_ENCODER = new TextEncoder();

async function pumpInput(
  source: AsyncIterable<Uint8Array>,
  input: RelaySink,
  canAdmit: () => boolean,
): Promise<void> {
  await readStreamWithDrain(source, {
    onChunk: async (chunk: Uint8Array): Promise<void> => {
      if (!canAdmit()) {
        return;
      }
      await input.write(chunk);
    },
  });
  await input.end();
}

async function reportStdoutForwardError(): Promise<void> {
  try {
    await writeStderrWithBackpressure(STDERR_ENCODER.encode("seatd-pipe: could not forward stdout\n"));
  } catch (stderrError: unknown) {
    if (!(stderrError instanceof Error)) {
      throw stderrError;
    }
  }
}

function forwardStream(
  capture: ChildV2Capture,
  descriptor: PipeStreamV2Descriptor,
  pumping: Promise<void>,
): void {
  const handled = pumping.then(
    () => undefined,
    async (error: unknown): Promise<void> => {
      capture.incomplete(descriptor);
      if (error instanceof Error && descriptor === "stdout") {
        await reportStdoutForwardError();
      }
    },
  );
  void handled.catch((error: unknown) => {
    if (!(error instanceof Error)) {
      throw error;
    }
  });
}

function createGuardedInput(run: StreamV2CaptureRun, rawInput: RelaySink): RelaySink {
  return {
    write: async (bytes: Uint8Array): Promise<void> => {
      if (!run.journal.canAdmitInput()) {
        throw new Error("pipe capture is unhealthy; refusing new input admission");
      }
      await rawInput.write(bytes);
    },
    end: (): void | Promise<void> => rawInput.end(),
  };
}

function pumpCallerInput(
  run: StreamV2CaptureRun,
  callerInput: (() => AsyncIterable<Uint8Array>) | undefined,
  guardedInput: RelaySink,
  isRelayed: boolean,
): void {
  if (isRelayed || callerInput === undefined) {
    return;
  }
  void pumpInput(callerInput(), guardedInput, () => run.journal.canAdmitInput()).catch((error: unknown) => {
    let detail = String(error);
    if (error instanceof Error) {
      detail = error.message;
    }
    run.journal.append(
      { kind: "gap", reason: "stream-incomplete", stream: "stdin", detail },
      { child: run.generation, at: run.timer.now() },
    );
  });
}

function startObservedV2Child(
  session: {
    readonly run: StreamV2CaptureRun;
    readonly actions: StreamV2ManagedActions;
    readonly callerInput: (() => AsyncIterable<Uint8Array>) | undefined;
  },
  call: {
    readonly argv: readonly string[];
    readonly options: Parameters<PipeRunDeps["start"]>[1];
  },
): PipeChild {
  const { run, actions, callerInput } = session;
  const { argv, options } = call;
  const proc = Bun.spawn({
    cmd: [...argv],
    cwd: options.cwd,
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const capture = new ChildV2Capture(
    run,
    { pid: proc.pid, stdout: proc.stdout, stderr: proc.stderr, command: argv[0] ?? "", cwd: options.cwd },
    options.isStdoutRelayed === true,
  );
  const childGeneration = run.generation;
  const guardedInput = createGuardedInput(run, sinkOf(proc.stdin));
  pumpCallerInput(run, callerInput, guardedInput, options.isRelayed === true);
  forwardStream(
    capture,
    "stderr",
    readStreamWithDrain(capture.output("stderr"), { onChunk: writeStderrWithBackpressure }),
  );
  let output: AsyncIterable<Uint8Array> | undefined = capture.output("stdout");
  if (options.isStdoutRelayed !== true) {
    forwardStream(capture, "stdout", readStreamWithDrain(output, { onChunk: writeStdoutWithBackpressure }));
    output = undefined;
  }
  const wrapped = childOf(proc, { input: guardedInput, output, signals: run.signals });
  const exited = wrapped.exited.then((result): ChildExit => {
    actions.detachChild(childGeneration);
    capture.died(result);
    return result;
  });
  try {
    actions.attachChild({
      generation: childGeneration,
      input: guardedInput,
      signal: wrapped.signal.bind(wrapped),
    });
  } catch (error) {
    proc.kill("SIGKILL");
    capture.abandonOutput();
    throw error;
  }
  return { ...wrapped, exited, abandonOutput: (): void => capture.abandonOutput() };
}

function publishers(
  journal: PipeJournal,
  options: PipeStreamV2Options,
): Pick<PipeStreamV2Session, "publish" | "publishAdapterFacts"> {
  function publish(body: PipeStreamV2Body, meta?: { readonly child?: number }): boolean {
    const result = journal.append(body, { ...meta, at: options.timer.now() });
    if (result.ok && result.frame.kind === "fact") {
      options.meter?.recordTurnEntry(adapterFactFromFrame(result.frame));
    }
    return result.ok;
  }
  return {
    publish,
    publishAdapterFacts(facts: readonly AdapterFact[], meta?: { readonly child?: number }): boolean {
      const { catalogRev } = journal.identity();
      return facts.every((fact) => publish(factBodyFromAdapterFact(fact, catalogRev), meta));
    },
  };
}

/** Opens a durable v2 stream session (journal directory + identity receipt + live stream & action sockets). */
function openPipeStreamV2(options: PipeStreamV2Options): PipeStreamV2Session {
  const opened = openPipeJournalFiles({
    directory: options.directory,
    ...(options.source !== undefined && { source: options.source }),
    ...(options.seat !== undefined && { seat: options.seat }),
    ...(options.episode !== undefined && { episode: options.episode }),
    now: (): number => options.timer.now(),
    ...(options.onUnhealthy !== undefined && { onUnhealthy: options.onUnhealthy }),
  });
  let socketServer: ReturnType<typeof openPipeStreamV2Socket> | undefined;
  let managedActions: StreamV2ManagedActions;
  try {
    socketServer = openPipeStreamV2Socket({ directory: options.directory, journal: opened.journal });
    managedActions = new StreamV2ManagedActions({
      ...options,
      journal: opened.journal,
      now: (): number => options.timer.now(),
    });
  } catch (error: unknown) {
    socketServer?.close();
    opened.close();
    throw error;
  }
  opened.journal.append(DEFAULT_RAW_CATALOG, { child: 0, at: options.timer.now() });
  const run: StreamV2CaptureRun = {
    journal: opened.journal,
    signals: options.signals,
    pending: new Set(),
    timer: options.timer,
    quietFlushMs: options.quietFlushMs ?? DEFAULT_QUIET_FLUSH_MS,
    parentPid: options.parentPid ?? null,
    generation: 0,
  };
  let isClosed = false;

  return {
    journal: opened.journal,
    socketPath: socketServer.socketPath,
    actions: managedActions,
    canAdmitInput: (): boolean => opened.journal.canAdmitInput(),
    ...publishers(opened.journal, options),
    start: (argv: readonly string[], startOptions: Parameters<PipeRunDeps["start"]>[1]): PipeChild =>
      startObservedV2Child(
        { run, actions: managedActions, callerInput: options.callerInput },
        { argv, options: startOptions },
      ),
    async close(exitCode: number | undefined): Promise<void> {
      if (isClosed) {
        return;
      }
      isClosed = true;
      await Promise.all([...run.pending].map((capture) => capture.finish()));
      managedActions.close();
      if (exitCode !== undefined) {
        opened.journal.seal(exitCode, { at: options.timer.now() });
      }
      socketServer.close();
      await socketServer.drained;
      opened.close();
    },
  };
}

export type { PipeStreamV2Options, PipeStreamV2Session };
export { DEFAULT_RAW_CATALOG, openPipeStreamV2 };
