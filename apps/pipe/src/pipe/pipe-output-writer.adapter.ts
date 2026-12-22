/*
 * The launcher's writes to its own stdout and stderr. Each write resolves once the bytes are in the OS pipe,
 * and waits for a slow reader without holding the event loop, so one stream that is not being read never
 * stops the other stream, signals or the daemon's traffic.
 */

/** One of the launcher's own output streams, with the write that is waiting on it. */
interface GuardedOutput {
  readonly name: string;
  readonly file: Pick<Bun.BunFile, "stat">;
  /** Whether it goes to a file, asked before the first forwarded write. */
  isFile: Promise<boolean> | undefined;
  stream(): NodeJS.WriteStream;
  isGuarded: boolean;
  reject: ((error: Error) => void) | undefined;
}

const guardedStdout: GuardedOutput = {
  name: "stdout",
  file: Bun.stdout,
  isFile: undefined,
  stream: () => process.stdout,
  isGuarded: false,
  reject: undefined,
};
const guardedStderr: GuardedOutput = {
  name: "stderr",
  file: Bun.stderr,
  isFile: undefined,
  stream: () => process.stderr,
  isGuarded: false,
  reject: undefined,
};

function ensureErrorGuard(output: GuardedOutput): void {
  if (output.isGuarded) {
    return;
  }
  output.isGuarded = true;
  // Bun emits an 'error' event on the stream on the next tick after write(bytes, cb) reports EPIPE.
  // Keeping a persistent listener absorbs that event and routes it to any active backpressure waiter.
  output.stream().on("error", (error: Error) => {
    const { reject } = output;
    output.reject = undefined;
    reject?.(error);
  });
}

/** Writes bytes honoring backpressure and flushing to the OS pipe before resolving. The loop stays free. */
function writeWithBackpressure(output: GuardedOutput, bytes: Uint8Array): Promise<void> {
  if (bytes.length === 0) {
    return Promise.resolve();
  }
  ensureErrorGuard(output);
  const stream = output.stream();
  // One that was refused is refused for good. macOS leaves a later write to a closed terminal waiting for ever.
  if (stream.errored) {
    return Promise.reject(stream.errored);
  }
  if (stream.destroyed || stream.writableEnded) {
    return Promise.reject(new Error(`${output.name} stream closed`));
  }
  return new Promise<void>((resolve, reject) => {
    let isCbDone = false;
    let isDrainDone = false;
    let isSettled = false;
    const cleanup = (): void => {
      stream.off("drain", onDrain);
      stream.off("close", onClose);
      if (output.reject === fail) {
        output.reject = undefined;
      }
    };
    const fail = (error: Error): void => {
      if (!isSettled) {
        isSettled = true;
        cleanup();
        reject(error);
      }
    };
    const finish = (): void => {
      if (!isSettled && isCbDone && isDrainDone) {
        isSettled = true;
        cleanup();
        resolve();
      }
    };
    const onDrain = (): void => {
      isDrainDone = true;
      finish();
    };
    const onClose = (): void => {
      fail(new Error(`${output.name} closed before drain`));
    };
    output.reject = fail;
    const isFlushed = stream.write(bytes, (error?: Error | null) => {
      if (error !== undefined && error !== null) {
        fail(error);
        return;
      }
      isCbDone = true;
      finish();
    });
    if (isFlushed) {
      isDrainDone = true;
      finish();
    } else {
      stream.once("drain", onDrain);
      stream.once("close", onClose);
    }
  });
}

function writeStdoutWithBackpressure(bytes: Uint8Array): Promise<void> {
  return writeWithBackpressure(guardedStdout, bytes);
}

function writeStderrWithBackpressure(bytes: Uint8Array): Promise<void> {
  return writeWithBackpressure(guardedStderr, bytes);
}

function codeOf(error: unknown): unknown {
  if (error instanceof Error && "code" in error) {
    return error.code;
  }
  return undefined;
}

/** macOS will not say what a closed terminal is once the shell that led it has ended, and answers EBADF. */
async function isRegularFile(file: GuardedOutput["file"]): Promise<boolean> {
  try {
    return (await file.stat()).isFile();
  } catch (error: unknown) {
    return codeOf(error) !== "EBADF";
  }
}

/**
 * Copies what a recorded program wrote. A terminal that has closed refuses it with EIO. A program writing there
 * itself would be told so and could go on, but a recorded one writes to the launcher, and would lose its own output
 * for good if the launcher stopped reading. So what a closed terminal does not take is dropped here, and the program
 * is read on. Any other refusal is the caller's to act on: a pipe nobody reads, or a file, which a failing disk also
 * refuses with EIO.
 */
async function forwardTo(output: GuardedOutput, bytes: Uint8Array): Promise<void> {
  const isFile = output.isFile ?? isRegularFile(output.file);
  output.isFile = isFile;
  try {
    await writeWithBackpressure(output, bytes);
  } catch (error: unknown) {
    if (codeOf(error) !== "EIO" || (await isFile)) {
      throw error;
    }
  }
}

function forwardToStdout(bytes: Uint8Array): Promise<void> {
  return forwardTo(guardedStdout, bytes);
}

/** The child's stderr, forwarded for an observed run. A caller that is slow to read it holds back only it. */
function forwardToStderr(bytes: Uint8Array): Promise<void> {
  return forwardTo(guardedStderr, bytes);
}

export { forwardToStderr, forwardToStdout, writeStderrWithBackpressure, writeStdoutWithBackpressure };
