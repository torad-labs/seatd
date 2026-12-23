import { ownBuildIdentity, starterBuildEntry } from "@seatd/protocol/build-identity";
import type { PipeStreamV2Descriptor } from "@seatd/protocol/pipe-stream-v2.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { ChildCapture, type ChildSubscriber } from "../pipe/pipe-child-capture.adapter.ts";
import type { PipeObservation } from "../pipe/pipe-observation.adapter.ts";
import {
  forwardToStderr,
  forwardToStdout,
  writeStderrWithBackpressure,
} from "../pipe/pipe-output-writer.adapter.ts";
import { childOf, sinkOf } from "../pipe/pipe-process.adapter.ts";
import { createRelay, type Relay, type RelaySink } from "../pipe/pipe-relay.service.ts";
import { ProgramEnded } from "../pipe/pipe-relay-framing.policy.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { readStreamWithDrain } from "../pipe/pipe-stream-drain.service.ts";
import type { AdapterReader } from "./pipe-adapter-reader.service.ts";
import type { StreamV2ManagedActions } from "./pipe-stream-v2-actions.service.ts";
import { recordStreamChild, type StreamV2CaptureRun } from "./pipe-stream-v2-capture.adapter.ts";

interface StreamRun extends Omit<StreamV2CaptureRun, "journal"> {
  readonly events?: PipeObservation | undefined;
  /** The adapter that reads each program, where that is all it does. */
  readonly reader?: AdapterReader | undefined;
  readonly pending: Set<ChildCapture>;
  generation: number;
}

function forwardDescriptors(
  capture: ChildCapture,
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
  forward("stderr", forwardToStderr);
  if (isRelayed) {
    return capture.output("stdout");
  }
  forward("stdout", forwardToStdout);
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
  capture: ChildCapture,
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

function createGuardedInput(actions: StreamV2ManagedActions | undefined, rawInput: RelaySink): RelaySink {
  if (actions === undefined) {
    return rawInput;
  }
  return {
    write: async (bytes: Uint8Array): Promise<void> => {
      if (!actions.options.journal.canAdmitInput()) {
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
  capture: ChildCapture,
  call: { readonly relay: Relay; readonly input: RelaySink; readonly source: AsyncIterable<Uint8Array> },
): void {
  const { relay, input, source } = call;
  void relay.pump(source).catch(async (error: unknown) => {
    if (error instanceof ProgramEnded) {
      return;
    }
    capture.incompleteInput(messageOf(error));
    // Nothing more reaches the program, so it is told so rather than left to wait.
    await endQuietly(input);
  });
}

function subscribersOf(
  run: StreamRun,
  actions: StreamV2ManagedActions | undefined,
  program: { readonly pid: number; readonly command: string; readonly cwd: string },
): ChildSubscriber[] {
  const subscribers: ChildSubscriber[] = [];
  if (run.events !== undefined) {
    subscribers.push(run.events.observe(run.generation, program.pid));
  }
  if (actions !== undefined) {
    subscribers.push(
      recordStreamChild({ ...run, journal: actions.options.journal }, run.generation, program),
    );
  }
  if (run.reader !== undefined) {
    subscribers.push(run.reader.observe(run.generation));
  }
  return subscribers;
}

function startStreamChild(
  session: {
    readonly run: StreamRun;
    readonly actions: StreamV2ManagedActions | undefined;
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
    env: {
      ...options.env,
      ...Object.fromEntries([starterBuildEntry(ownBuildIdentity(Bun.version))]),
      ...(actions !== undefined && { [SEATD_VARIABLE.pipeParentSource.current]: actions.source }),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  run.generation += 1;
  const childGeneration = run.generation;
  const capture = new ChildCapture(
    run,
    proc,
    options.isStdoutRelayed === true && !session.isDriven,
    subscribersOf(run, actions, { pid: proc.pid, command: argv[0] ?? "", cwd: options.cwd }),
  );
  const guardedInput = createGuardedInput(actions, capture.input(sinkOf(proc)));
  // Registered launches bind the relay that also handles swaps. A standalone
  // launch needs the same single boundary-aware writer, without control hooks.
  let standalone: Relay | undefined;
  if (options.isRelayed !== true) {
    standalone = createRelay(guardedInput);
    actions?.bindRelayInsert(standalone.insertManaged);
    if (callerInput !== undefined) {
      pumpCallerInput(capture, { relay: standalone, input: guardedInput, source: callerInput() });
    }
  }
  const output = forwardDescriptors(capture, session.isManaged, options.isStdoutRelayed === true);
  const wrapped = childOf(proc, { input: guardedInput, output, signals: run.signals });
  const exited = wrapped.exited.then((result): ChildExit => {
    standalone?.stop();
    actions?.detachChild(childGeneration);
    capture.died(result);
    return result;
  });
  try {
    actions?.attachChild({ generation: childGeneration, signal: wrapped.signal }, options.isCandidate);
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
    ...(actions !== undefined && { commitDriver: () => actions.commitCandidate(childGeneration) }),
    ...(options.isStdoutRelayed === true && { abandonOutput: (): void => capture.incomplete("stdout") }),
  };
}

export type { StreamRun };
export { startStreamChild };
