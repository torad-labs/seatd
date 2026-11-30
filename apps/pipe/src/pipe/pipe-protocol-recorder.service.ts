import { sessionIdOf } from "./pipe-model-switch.policy.ts";
import { DEFAULT_DRAIN_GRACE_MS } from "./pipe-open-turn.service.ts";
import { createProtocolRecorder, type ProtocolRecorder } from "./pipe-protocol-recorder.policy.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { PipeChild, PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { createDrainTrigger, type DrainTrigger, readStreamWithDrain } from "./pipe-stream-drain.service.ts";

/*
 * Passive stdin/stdout tee wiring for `seatd-pipe --record <dir>`. When recording is disabled, returns
 * `undefined` so the launcher's default relay and stdout inheritance paths stay untouched. When enabled,
 * tees caller stdin (`app->cli`) and relayed stdout (`cli->app`) without mutating or reordering bytes,
 * honoring stdout write backpressure and bounding post-exit draining if a grandchild holds stdout open.
 */

interface AttachedProtocolRecorder {
  readonly deps: PipeRunDeps;
  plainOutputHooks(firstChild: PipeChild): { onChildStarted(child: PipeChild): void };
  finish(): Promise<void>;
}

function teeInput(source: AsyncIterable<Uint8Array>, recorder: ProtocolRecorder): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => {
      const inner = source[Symbol.asyncIterator]();
      return {
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          const read = await inner.next();
          if (read.done !== true) {
            recorder.observe("app->cli", read.value);
          }
          return read;
        },
      };
    },
  };
}

async function pumpStdout(
  source: AsyncIterable<Uint8Array>,
  options: {
    writeStdout(bytes: Uint8Array): void | Promise<void>;
    readonly drain: DrainTrigger;
    onError(line: string): void;
  },
): Promise<void> {
  try {
    await readStreamWithDrain(source, {
      onChunk: async (chunk: Uint8Array): Promise<void> => {
        await options.writeStdout(chunk);
      },
      drain: options.drain,
      onError: options.onError,
    });
  } catch (error: unknown) {
    options.onError(`seatd-pipe: recorded stdout stream failed: ${describeError(error)}`);
  }
}

function seatLabelOf(planSeat: string, optionName: string | undefined): string {
  if (planSeat.length > 0) {
    return planSeat;
  }
  if (optionName !== undefined && optionName.length > 0) {
    return optionName;
  }
  return "local";
}

/** Attaches passive stdin/stdout recording when `--record <dir>` is set; undefined when disabled. */
function attachProtocolRecorder(
  deps: PipeRunDeps,
  options: {
    readonly record: string | undefined;
    readonly name?: string | undefined;
    readonly args: readonly string[];
  },
  registration: Pick<Registration, "plan" | "hostSession">,
): AttachedProtocolRecorder | undefined {
  const { record } = options;
  const { appendRecordLine } = deps;
  if (record === undefined || appendRecordLine === undefined) {
    return undefined;
  }
  const recorder = createProtocolRecorder({
    recordDir: record,
    seat: seatLabelOf(registration.plan.seat, options.name),
    hostSession: registration.hostSession,
    initialCliSessionId: sessionIdOf(options.args),
    now: deps.now ?? ((): number => Date.now()),
    writeLine: appendRecordLine,
    onError: deps.err,
  });
  const observeOutput =
    (write: (bytes: Uint8Array) => void | Promise<void>) =>
    (bytes: Uint8Array): void | Promise<void> => {
      recorder.observe("cli->app", bytes);
      return write(bytes);
    };
  const { desktop, writeStdout } = deps;
  let plainStdoutDone: Promise<void> = Promise.resolve();
  let activeDrain: DrainTrigger | undefined;
  const attachPlainStdout = (child: PipeChild): void => {
    const { output } = child;
    if (output === undefined || writeStdout === undefined) {
      return;
    }
    activeDrain?.trigger(DEFAULT_DRAIN_GRACE_MS);
    const nextDrain = createDrainTrigger();
    activeDrain = nextDrain;
    plainStdoutDone = plainStdoutDone.then(() =>
      pumpStdout(output, {
        writeStdout: observeOutput(writeStdout),
        drain: nextDrain,
        onError: deps.err,
      }),
    );
  };
  const wrappedDeps: PipeRunDeps = {
    ...deps,
    callerInput: (): AsyncIterable<Uint8Array> => teeInput(deps.callerInput(), recorder),
    ...(desktop !== undefined && { desktop: { ...desktop, write: observeOutput(desktop.write) } }),
  };
  return {
    deps: wrappedDeps,
    plainOutputHooks: (firstChild: PipeChild): { onChildStarted(child: PipeChild): void } => {
      attachPlainStdout(firstChild);
      return { onChildStarted: attachPlainStdout };
    },
    finish: async (): Promise<void> => {
      activeDrain?.trigger(DEFAULT_DRAIN_GRACE_MS);
      await plainStdoutDone;
      recorder.flush();
    },
  };
}

export type { AttachedProtocolRecorder };
export { attachProtocolRecorder };
