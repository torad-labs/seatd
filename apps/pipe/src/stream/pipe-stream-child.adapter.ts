import { ownBuildIdentity, starterBuildEntry } from "@seatd/protocol/build-identity";
import type { PipeProcessWindow, PipeStreamV2Descriptor } from "@seatd/protocol/pipe-stream.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { messageOf } from "@seatd/protocol/thrown-error";
import { ChildCapture, type ChildSubscriber } from "../pipe/pipe-child-capture.adapter.ts";
import { startChild } from "../pipe/pipe-child-start.adapter.ts";
import type { PipeObservation } from "../pipe/pipe-observation.adapter.ts";
import type { PipeTerminal } from "../pipe/pipe-options.policy.ts";
import {
  forwardToStderr,
  forwardToStdout,
  writeStderrWithBackpressure,
} from "../pipe/pipe-output-writer.adapter.ts";
import { childOf } from "../pipe/pipe-process.adapter.ts";
import { createRelay, type Relay, type RelaySink } from "../pipe/pipe-relay.service.ts";
import { ProgramEnded } from "../pipe/pipe-relay-framing.policy.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { readStreamWithDrain } from "../pipe/pipe-stream-drain.service.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";
import type { SeatlessStart } from "./pipe-seatless-start.policy.ts";
import type { StreamV2ManagedActions } from "./pipe-stream-actions.service.ts";
import { recordStreamChild, type StreamV2CaptureRun } from "./pipe-stream-capture.adapter.ts";

interface StreamRun extends Omit<StreamV2CaptureRun, "journal"> {
  readonly events?: PipeObservation | undefined;
  readonly pending: Set<ChildCapture>;
  /** Whether the outputs are read until they end, however long after the program that is. */
  readonly isReadToEnd?: boolean;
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
  journal: PipeJournal | undefined,
  program: {
    readonly pid: number;
    readonly command: string;
    readonly cwd: string;
    readonly terminal: PipeTerminal | undefined;
    readonly window: PipeProcessWindow | undefined;
  },
): ChildSubscriber[] {
  const subscribers: ChildSubscriber[] = [];
  if (run.events !== undefined) {
    subscribers.push(run.events.observe(run.generation, program.pid));
  }
  if (journal !== undefined) {
    subscribers.push(recordStreamChild({ ...run, journal }, run.generation, program));
  }
  return subscribers;
}

/** What the program finds in its environment: what it was given, and which pipe it runs in unless it has no seat. */
function environmentOf(
  given: Record<string, string>,
  session: {
    readonly seatless: SeatlessStart | undefined;
    readonly actions: StreamV2ManagedActions | undefined;
  },
): Record<string, string> {
  const { seatless, actions } = session;
  if (seatless !== undefined) {
    return given;
  }
  return {
    ...given,
    ...Object.fromEntries([starterBuildEntry(ownBuildIdentity(Bun.version))]),
    ...(actions !== undefined && { [SEATD_VARIABLE.pipeParentSource.current]: actions.source }),
  };
}

function startStreamChild(
  session: {
    readonly run: StreamRun;
    /** Where the program is recorded; none for a launch that lost its journal. */
    readonly journal: PipeJournal | undefined;
    /** What reaches the program from outside; none for a launch without a journal or a seat. */
    readonly actions: StreamV2ManagedActions | undefined;
    readonly seatless: SeatlessStart | undefined;
    readonly isDriven: boolean;
    readonly isManaged: boolean;
    /** The terminal this launch has the launcher hold for each of its programs; none for a program on pipes. */
    readonly terminal: PipeTerminal | undefined;
    /** How the windows of each of its programs are shown; none for a launch that did not ask. */
    readonly window: PipeProcessWindow | undefined;
    readonly callerInput: (() => AsyncIterable<Uint8Array>) | undefined;
  },
  call: {
    readonly argv: readonly string[];
    readonly options: Parameters<PipeRunDeps["start"]>[1];
  },
): PipeChild {
  const { run, actions, callerInput, seatless } = session;
  const shownOn = { terminal: session.terminal, window: session.window };
  const { argv, options } = call;
  const started = startChild(argv, {
    cwd: options.cwd,
    env: environmentOf(options.env, session),
    ...shownOn,
    hasInput: seatless?.hasInput !== false,
    hasChannel: seatless?.hasChannel === true,
  });
  const proc = started.child;
  run.generation += 1;
  const childGeneration = run.generation;
  const capture = new ChildCapture(
    run,
    started.captured,
    options.isStdoutRelayed === true && !session.isDriven,
    subscribersOf(run, session.journal, {
      pid: proc.pid,
      command: argv[0] ?? "",
      cwd: options.cwd,
      ...shownOn,
    }),
  );
  const guardedInput = createGuardedInput(actions, capture.input(started.input));
  // Registered launches bind the relay that also handles swaps. A standalone
  // launch needs the same single boundary-aware writer, without control hooks.
  let standalone: Relay | undefined;
  if (options.isRelayed !== true) {
    standalone = createRelay(guardedInput);
    actions?.bindRelayInsert(standalone.insertManaged);
    if (callerInput !== undefined && seatless?.hasInput !== false) {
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
