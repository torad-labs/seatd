import type { PipeEvent, PipeEventBody, PipeEventStream } from "@seatd/protocol/pipe-events";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { openPipeEventServer } from "../adapters/host-files/pipe-events.adapter.ts";
import type { mirrorLegacy } from "../stream-v2/pipe-legacy-events.service.ts";
import { ChildCapture, type ObservationRun } from "./pipe-child-capture.adapter.ts";
import { writeStderrWithBackpressure, writeStdoutWithBackpressure } from "./pipe-output-writer.adapter.ts";
import { childOf, sinkOf } from "./pipe-process.adapter.ts";
import type { RelaySink } from "./pipe-relay.types.ts";
import { ProgramEnded } from "./pipe-relay-framing.policy.ts";
import type { ChildExit, PipeChild, PipeRunDeps } from "./pipe-run.types.ts";
import { readStreamWithDrain } from "./pipe-stream-drain.service.ts";
import type { PipeTimer } from "./pipe-timer.service.ts";

type Mirror = ReturnType<typeof mirrorLegacy>;
interface PipeObservation {
  readonly start: PipeRunDeps["start"];
  close(code: number | undefined): Promise<void>;
}

/**
 * Pump only the streams the launcher normally inherits. The owner of the descriptor closes it. What the caller sends
 * once the program has ended is nothing the program was given, so what was captured of its input is still whole.
 */
async function copyInput(input: RelaySink): Promise<void> {
  await readStreamWithDrain(process.stdin, {
    onChunk: async (chunk: Uint8Array): Promise<void> => {
      try {
        await input.write(chunk);
      } catch (error: unknown) {
        if (!(error instanceof ProgramEnded)) {
          throw error;
        }
      }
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
  run: ObservationRun & { mirror?: Mirror },
  argv: readonly string[],
  options: Parameters<PipeRunDeps["start"]>[1],
): PipeChild {
  const proc = Bun.spawn({
    cmd: [...argv],
    cwd: options.cwd,
    env: {
      ...options.env,
      ...(run.mirror !== undefined && { [SEATD_VARIABLE.pipeParentSource.current]: run.mirror.source }),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const capture = new ChildCapture(run, proc, options.isStdoutRelayed === true);
  const input = capture.input(sinkOf(proc));
  if (options.isRelayed !== true) {
    forward(capture, "stdin", copyInput(input));
  }
  forward(
    capture,
    "stderr",
    readStreamWithDrain(capture.output("stderr"), { onChunk: writeStderrWithBackpressure }),
  );
  let output: AsyncIterable<Uint8Array> | undefined = capture.output("stdout");
  if (options.isStdoutRelayed !== true) {
    forward(capture, "stdout", readStreamWithDrain(output, { onChunk: writeStdoutWithBackpressure }));
    output = undefined;
  }
  const wrapped = childOf(proc, { input, output, signals: run.signals });
  const commitDriver = run.mirror?.attach(run.generation, {
    command: argv[0] ?? "",
    cwd: options.cwd,
    child: wrapped,
    isCandidate: options.isCandidate === true,
  });
  const exited = wrapped.exited.then((result): ChildExit => {
    capture.died(result);
    return result;
  });
  return {
    ...wrapped,
    exited,
    ...(commitDriver !== undefined && { commitDriver }),
    abandonOutput: (): void => capture.abandonOutput(),
  };
}

/** One identity and sequence space per launcher, one child number per actual spawn, including swaps. */
function openPipeObservation(
  directory: string,
  signals: PipeRunDeps["signals"],
  timer: PipeTimer,
  mirror?: Mirror,
): PipeObservation {
  const server = openPipeEventServer(directory);
  const run = crypto.randomUUID();
  let seq = 0;
  let isClosed = false;
  const publish = (body: PipeEventBody): void => {
    if (!isClosed) {
      seq += 1;
      const event: PipeEvent = { v: 1, run, seq, at: timer.now(), ...body };
      server.publish(`${JSON.stringify(event)}\n`);
      mirror?.event(body);
    }
  };
  const state: ObservationRun & { mirror?: Mirror } = {
    ...(mirror !== undefined && { mirror }),
    signals,
    publish,
    pending: new Set(),
    timer,
    generation: 0,
  };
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
