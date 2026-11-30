import { sessionIdOf } from "./pipe-model-switch.policy.ts";
import { createProtocolRecorder, type ProtocolRecorder } from "./pipe-protocol-recorder.policy.ts";
import type { PipeChild, PipeRunDeps, Registration } from "./pipe-run.types.ts";

/*
 * Passive stdin/stdout tee wiring for `seatd-pipe --record <dir>`. When recording is disabled, returns
 * `undefined` so the launcher's default relay and stdout inheritance paths stay untouched. When enabled,
 * tees caller stdin (`app->cli`) and relayed stdout (`cli->app`) without mutating or reordering bytes.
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

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function pumpStdout(
  source: AsyncIterable<Uint8Array>,
  writeStdout: (bytes: Uint8Array) => void,
  onError: (line: string) => void,
): Promise<void> {
  try {
    for await (const chunk of source) {
      writeStdout(chunk);
    }
  } catch (error: unknown) {
    onError(`seatd-pipe: recorded stdout stream failed: ${describeError(error)}`);
  }
}

/** Attaches passive stdin/stdout recording when `--record <dir>` is set; undefined when disabled. */
function attachProtocolRecorder(
  deps: PipeRunDeps,
  options: { readonly record: string | undefined; readonly args: readonly string[] },
  registration: Pick<Registration, "plan" | "hostSession">,
): AttachedProtocolRecorder | undefined {
  const { record } = options;
  const { appendRecordLine } = deps;
  if (record === undefined || appendRecordLine === undefined) {
    return undefined;
  }
  const recorder = createProtocolRecorder({
    recordDir: record,
    seat: registration.plan.seat,
    hostSession: registration.hostSession,
    initialCliSessionId: sessionIdOf(options.args),
    now: deps.now ?? ((): number => Date.now()),
    writeLine: appendRecordLine,
    onError: deps.err,
  });
  const observeOutput =
    (write: (bytes: Uint8Array) => void) =>
    (bytes: Uint8Array): void => {
      recorder.observe("cli->app", bytes);
      write(bytes);
    };
  const { desktop, writeStdout } = deps;
  let plainStdoutDone: Promise<void> = Promise.resolve();
  const attachPlainStdout = (child: PipeChild): void => {
    if (child.output === undefined || writeStdout === undefined) {
      return;
    }
    const next = pumpStdout(child.output, observeOutput(writeStdout), deps.err);
    plainStdoutDone = plainStdoutDone.then(() => next);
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
      await plainStdoutDone;
      recorder.flush();
    },
  };
}

export type { AttachedProtocolRecorder };
export { attachProtocolRecorder };
