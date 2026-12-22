import type { PipeStreamV2Descriptor } from "@seatd/protocol/pipe-stream-v2.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  writeStderrWithBackpressure,
  writeStdoutWithBackpressure,
} from "../pipe/pipe-output-writer.adapter.ts";
import { childOf, sinkOf } from "../pipe/pipe-process.adapter.ts";
import { createRelay, type Relay, type RelaySink } from "../pipe/pipe-relay.service.ts";
import { ProgramEnded } from "../pipe/pipe-relay-framing.policy.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { readStreamWithDrain } from "../pipe/pipe-stream-drain.service.ts";
import type { StreamV2ManagedActions } from "./pipe-stream-v2-actions.service.ts";
import { ChildV2Capture, type StreamV2CaptureRun } from "./pipe-stream-v2-capture.adapter.ts";

function forwardDescriptors(
  capture: ChildV2Capture,
  isManaged: boolean,
  isRelayed: boolean,
): AsyncIterable<Uint8Array> | undefined {
  function forward(descriptor: PipeStreamV2Descriptor, write: (bytes: Uint8Array) => Promise<void>): void {
    let onChunk = write;
    if (isManaged) {
      onChunk = (): Promise<void> => Promise.resolve();
    }
    forwardStream(capture, descriptor, readStreamWithDrain(capture.output(descriptor), { onChunk }));
  }
  forward("stderr", writeStderrWithBackpressure);
  if (isRelayed) {
    return capture.output("stdout");
  }
  forward("stdout", writeStdoutWithBackpressure);
  return undefined;
}
const STDERR_ENCODER = new TextEncoder();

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

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function endQuietly(input: RelaySink): Promise<void> {
  try {
    await input.end();
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: the program's input was not closed: ${messageOf(error)}\n`);
  }
}

function pumpCallerInput(
  run: StreamV2CaptureRun,
  call: { readonly relay: Relay; readonly input: RelaySink; readonly source: AsyncIterable<Uint8Array> },
): void {
  const { generation } = run;
  const { relay, input, source } = call;
  void relay.pump(source).catch(async (error: unknown) => {
    if (error instanceof ProgramEnded) {
      return;
    }
    run.journal.append(
      { kind: "gap", reason: "stream-incomplete", stream: "stdin", detail: messageOf(error) },
      { child: generation, at: run.timer.now() },
    );
    // Nothing more reaches the program, so it is told so rather than left to wait.
    await endQuietly(input);
  });
}

function startObservedV2Child(
  session: {
    readonly run: StreamV2CaptureRun;
    readonly actions: StreamV2ManagedActions;
    readonly isDriven: boolean;
    readonly isManaged: boolean;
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
    env: { ...options.env, [SEATD_VARIABLE.pipeParentSource.current]: run.journal.identity().source },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const capture = new ChildV2Capture(
    run,
    { pid: proc.pid, stdout: proc.stdout, stderr: proc.stderr, command: argv[0] ?? "", cwd: options.cwd },
    options.isStdoutRelayed === true && !session.isDriven,
  );
  const childGeneration = run.generation;
  const guardedInput = createGuardedInput(run, sinkOf(proc));
  // Registered launches bind the relay that also handles swaps. A standalone
  // launch needs the same single boundary-aware writer, without control hooks.
  let standalone: Relay | undefined;
  if (options.isRelayed !== true) {
    standalone = createRelay(guardedInput);
    actions.bindRelayInsert(standalone.insertManaged);
    if (callerInput !== undefined) {
      pumpCallerInput(run, { relay: standalone, input: guardedInput, source: callerInput() });
    }
  }
  const output = forwardDescriptors(capture, session.isManaged, options.isStdoutRelayed === true);
  const wrapped = childOf(proc, { input: guardedInput, output, signals: run.signals });
  const exited = wrapped.exited.then((result): ChildExit => {
    standalone?.stop();
    actions.detachChild(childGeneration);
    capture.died(result);
    return result;
  });
  try {
    actions.attachChild(
      {
        generation: childGeneration,
        signal: wrapped.signal.bind(wrapped),
      },
      options.isCandidate,
    );
  } catch (error) {
    if (session.isManaged) {
      proc.kill("SIGKILL");
      capture.incomplete("stdout");
      throw error;
    }
    process.stderr.write(`seatd-pipe: no actions reach ${argv[0]} from outside: ${messageOf(error)}\n`);
  }
  return {
    ...wrapped,
    exited,
    commitDriver: () => actions.ready(childGeneration),
    abandonOutput: (): void => capture.incomplete("stdout"),
  };
}

export { startObservedV2Child };
