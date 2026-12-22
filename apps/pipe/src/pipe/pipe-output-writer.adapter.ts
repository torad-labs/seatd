/*
 * The launcher's writes to its own stdout and stderr. Each write resolves once the bytes are in the OS pipe,
 * and waits for a slow reader without holding the event loop, so one stream that is not being read never
 * stops the other stream, signals or the daemon's traffic.
 */

/** One of the launcher's own output streams, with the write that is waiting on it. */
interface GuardedOutput {
  readonly name: string;
  readonly file: Pick<Bun.BunFile, "stat">;
  stream(): NodeJS.WriteStream;
  isGuarded: boolean;
  reject: ((error: Error) => void) | undefined;
}

const guardedStdout: GuardedOutput = {
  name: "stdout",
  file: Bun.stdout,
  stream: () => process.stdout,
  isGuarded: false,
  reject: undefined,
};
const guardedStderr: GuardedOutput = {
  name: "stderr",
  file: Bun.stderr,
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

/** Whether a write was refused because the terminal it went to has closed. A failing disk says EIO of a file. */
async function isClosedTerminal(output: GuardedOutput, error: unknown): Promise<boolean> {
  if (!(error instanceof Error && "code" in error && error.code === "EIO")) {
    return false;
  }
  return (await output.file.stat()).isCharacterDevice();
}

/**
 * Copies what a recorded program wrote. A terminal that has closed refuses a write with an error, which a program
 * writing to it directly can live with. A recorded one writes to the launcher's pipe, and would be ended by SIGPIPE
 * if that closed too. So what the closed terminal does not take is dropped here, and the program is read on. Any
 * other refusal is the caller's to act on: a pipe nobody reads ends the program, as it would without the launcher.
 */
async function forwardTo(output: GuardedOutput, bytes: Uint8Array): Promise<void> {
  try {
    await writeWithBackpressure(output, bytes);
  } catch (error: unknown) {
    if (!(await isClosedTerminal(output, error))) {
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
