/*
 * What a test waits for while a real process, a socket, a file or a drain gets there. Nothing here decides from a
 * clock that what is waited for will never come: how long a process takes on a loaded runner is not what a test
 * measures, and a bound of its own, shorter than the test's, failed a case that was only slow. A wait ends when the
 * thing happens, when the thing it waits on is over (`Ending`: a process that exited says so, with what it said last),
 * or when the runner stops waiting for the test. The runner's timeout does not say what the test waited for, so a
 * wait that is still going says it on stderr: the clock only decides when to print, never when to give up.
 */

const POLL_MS = 1;
/** How long a wait goes on before it says what it is waiting for, well under the runner's timeout (30 s). */
const NOTE_AFTER_MS = 10_000;
/** How many of a process's last stderr lines a failure carries. */
const STDERR_LINES = 12;
/** How much of a process's stderr is kept for that: the last of it. */
const STDERR_KEPT_CHARS = 16_384;
/**
 * How long a reason waits for stderr to finish after the exit, which only decides whether its last lines are in the
 * message: a program the process started may hold the pipe open, and the reason is given all the same.
 */
const STDERR_GRACE_MS = 250;

/** Whether what a test waits on is over, so that what it waits for can no longer come. */
interface Ending {
  /** Why it can no longer come, or undefined while it still can. */
  reason(): Promise<string | undefined>;
}

/** A process a test started with its stderr piped. */
interface WatchedProcess {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly stderr: ReadableStream<Uint8Array>;
}

interface WaitOptions {
  /** What ends the wait early, with its reason. */
  readonly ending?: Ending;
  /** How long the wait goes on before it says what it waits for; `NOTE_AFTER_MS` when left out. */
  readonly noteAfterMs?: number;
  /** Where it says so; stderr when left out. */
  say?(line: string): void;
}

function lastLines(text: string): string {
  return text.trimEnd().split("\n").slice(-STDERR_LINES).join("\n");
}

/**
 * The ending of a process: it exited, or a signal ended it. Reading its stderr starts here, so a pipe nobody drains
 * never stops it, and the reason carries the last lines it had said by then.
 */
function endingOf(child: WatchedProcess): Ending {
  let said = "";
  const decoder = new TextDecoder();
  const drained = (async (): Promise<void> => {
    for await (const chunk of child.stderr) {
      said = `${said}${decoder.decode(chunk, { stream: true })}`.slice(-STDERR_KEPT_CHARS);
    }
  })().catch((error: unknown) => {
    reportError(error);
  });
  return {
    reason: async (): Promise<string | undefined> => {
      if (child.exitCode === null && child.signalCode === null) {
        return undefined;
      }
      await Promise.race([drained, Bun.sleep(STDERR_GRACE_MS)]);
      let how = `signal ${child.signalCode}`;
      if (child.signalCode === null) {
        how = `code ${child.exitCode}`;
      }
      const lines = lastLines(said);
      if (lines === "") {
        return `the process exited with ${how}, and had said nothing on stderr`;
      }
      return `the process exited with ${how}; its last stderr lines:\n${lines}`;
    },
  };
}

/** Says what is waited for once the wait has gone on for `afterMs`; the returned end stops it. */
function noted(what: string, options: WaitOptions | undefined): () => void {
  const say =
    options?.say ??
    ((line: string): void => {
      void Bun.write(Bun.stderr, line).catch((error: unknown) => {
        reportError(error);
      });
    });
  const timer = setTimeout(() => {
    say(`still waiting for ${what}\n`);
  }, options?.noteAfterMs ?? NOTE_AFTER_MS);
  timer.unref();
  return (): void => clearTimeout(timer);
}

/**
 * Waits for `predicate` to hold. A process that is over before it does fails the wait at once with what was
 * awaited and why it cannot come; a predicate that holds as the process ends still counts, since it is read after
 * the ending.
 */
async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  what = "what the test waited for",
  options?: WaitOptions,
): Promise<void> {
  const end = noted(what, options);
  try {
    for (;;) {
      const reason = await options?.ending?.reason();
      if (await predicate()) {
        return;
      }
      if (reason !== undefined) {
        throw new Error(`never saw ${what}: ${reason}`);
      }
      await Bun.sleep(POLL_MS);
    }
  } finally {
    end();
  }
}

/** What `pending` settles to, saying on stderr what it is waited for if it is still pending after a while. */
async function awaiting<T>(pending: Promise<T>, what: string, options?: WaitOptions): Promise<T> {
  const end = noted(what, options);
  try {
    return await pending;
  } finally {
    end();
  }
}

export type { Ending, WaitOptions };
export { awaiting, endingOf, waitUntil };
