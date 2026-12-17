import { type End, own, runningFile } from "./_acp-owned-processes.ts";

/*
 * What a test waits for while a real process, a socket, a file or a drain gets there. Nothing here decides from a
 * clock that what is waited for will never come: how long a process takes on a loaded runner is not what a test
 * measures, and a bound of its own, shorter than the test's, failed a case that was only slow. A wait ends when the
 * thing happens, when the thing it waits on is over (`Ending`: a process that exited says so, with what it said last),
 * or when the test is over.
 *
 * A test that outlasts the runner's timeout is left suspended, its `finally` never run. So every wait is owned like
 * a process is (`_acp-owned-processes.ts`): it is registered with the test file that was running, and when it ends
 * (`endOwned`, which a file may call from its `afterAll`, or from an `afterEach` when its tests run one at a time) or
 * another file runs, the wait stops polling and throws into the scene's own cleanup, naming the wait and its file. No
 * file has to remember a line for the second: Bun names no test that ended among concurrent ones, refuses a hook
 * registered from inside one, and evaluates this module once for all files, so the wait itself looks at which file
 * runs. A wait whose test timed out inside a file therefore goes on polling until that file is over, and no longer.
 *
 * What is not covered: after a timed-out test in the last file of a worker, there is no later file, so what the test
 * owned (the wait's polling, a process, a folder) lives until it ends by itself, as it did before waits were owned.
 * This Bun gives a test no event for the end of a file or of the process, and no helper ends a process by a number it
 * kept: a process ends only through the handle Bun ties to the child it just started.
 *
 * The runner's timeout does not say what the test waited for, so a wait that is still going says it on stderr: the
 * clock only decides when to print, never when to give up.
 */

const POLL_MS = 1;
/** How long a wait goes on before it says what it is waiting for, well under the runner's timeout (30 s). */
const NOTE_AFTER_MS = 10_000;
/** How many of a process's last stderr lines a failure carries. */
const STDERR_LINES = 12;
/** How much of a process's stderr is kept for that: the last of it. */
const STDERR_KEPT_CHARS = 16_384;
/**
 * How long a reason waits for the process's output to finish after the exit, which only decides whether its last
 * lines are in the message and in what the test reads: a program the process started may hold a pipe open, and the
 * reason is given all the same.
 */
const OUTPUT_GRACE_MS = 250;

/** Whether what a test waits on is over, so that what it waits for can no longer come. */
interface Ending {
  /** Settles when it is over. */
  readonly exited: Promise<unknown>;
  /** Why it can no longer come, or undefined while it still can; given once its output has been read. */
  reason(): Promise<string | undefined>;
}

/** A process a test started with its stderr piped. */
interface WatchedProcess {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly exited: Promise<unknown>;
  readonly stderr: ReadableStream<Uint8Array>;
}

interface EndingOptions {
  /** What else the test reads of the process (its stdout into `said()`): the reason waits for it to be read too. */
  readonly readers?: readonly Promise<unknown>[];
}

interface WaitOptions {
  /** What ends the wait early, with its reason. */
  readonly ending?: Ending;
  /** How long between two looks at what is waited for; `POLL_MS` when left out. */
  readonly pollMs?: number;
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
 * never stops it, and the reason carries the last lines it had said, once stderr and whatever else the test reads
 * of it (`readers`) have been read to their end, so a last line written just before the exit is not missed.
 */
function endingOf(child: WatchedProcess, options?: EndingOptions): Ending {
  let said = "";
  const decoder = new TextDecoder();
  const drained = (async (): Promise<void> => {
    for await (const chunk of child.stderr) {
      said = `${said}${decoder.decode(chunk, { stream: true })}`.slice(-STDERR_KEPT_CHARS);
    }
  })().catch((error: unknown) => {
    reportError(error);
  });
  const everything = Promise.all([drained, ...(options?.readers ?? [])]);
  return {
    exited: child.exited,
    reason: async (): Promise<string | undefined> => {
      if (child.exitCode === null && child.signalCode === null) {
        return undefined;
      }
      await Promise.race([everything, Bun.sleep(OUTPUT_GRACE_MS)]);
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
function noted(what: string, options: WaitOptions | undefined): End {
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

/** A wait's hold on its owner: `stopping` is aborted when the owner ends, and `release` lets go of it. */
interface Owned {
  readonly stopping: AbortController;
  /** The test file that was running when the wait began. */
  readonly file: string;
  /** Whether the wait's owner has ended, or another file runs. */
  isOver(): boolean;
  release(): void;
}

function ownedWait(): Owned {
  const file = runningFile();
  const stopping = new AbortController();
  let isDone = false;
  const end = own(() => {
    if (!isDone) {
      stopping.abort();
    }
  });
  return {
    stopping,
    file,
    isOver: (): boolean => stopping.signal.aborted || runningFile() !== file,
    release: (): void => {
      isDone = true;
      end();
    },
  };
}

/** What a wait throws when its test is over: what it waited for, and the file it began in. */
class EndedWait extends Error {
  constructor(what: string, file: string) {
    super(`the test ended while it waited for ${what} (started in ${file})`);
    this.name = "EndedWait";
  }
}

function endedError(what: string, file: string): Error {
  return new EndedWait(what, file);
}

/**
 * Waits for `predicate` to hold. A process that is over before it does fails the wait at once with what was
 * awaited and why it cannot come; a predicate that holds as the process ends still counts, since it is read after
 * the ending. A wait whose test is over stops looking and throws, so the scene unwinds into its own cleanup.
 */
async function lookUntil(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  options: WaitOptions | undefined,
): Promise<void> {
  const owned = ownedWait();
  const end = noted(what, options);
  try {
    for (;;) {
      if (owned.isOver()) {
        throw endedError(what, owned.file);
      }
      // Nothing is awaited between two looks but the sleep, and a predicate that answers at once is not awaited: a
      // test resumes in the same turn of the event loop as when this wait was only a loop over a sleep, so what two
      // pending things do first is left as it was.
      let reason: string | undefined;
      if (options?.ending !== undefined) {
        reason = await options.ending.reason();
      }
      const looked = predicate();
      let isHeld = looked === true;
      if (typeof looked !== "boolean") {
        isHeld = await looked;
      }
      if (isHeld) {
        return;
      }
      if (reason !== undefined) {
        throw new Error(`never saw ${what}: ${reason}`);
      }
      await Bun.sleep(options?.pollMs ?? POLL_MS);
    }
  } finally {
    end();
    owned.release();
  }
}

/**
 * A wait's outcome as its caller gets it, and no more: a wait whose test is over throws into the code awaiting it, and
 * when nothing awaits it (a passing test left it behind) the throw is not an unhandled error, which Bun would count
 * against whichever test of the next file is running. A wait left behind is not reported: Bun gives a helper no event
 * for the end of a file or of the process, so reporting it would depend on a later file running long enough to see it.
 */
function handled<T>(waiting: Promise<T>): Promise<T> {
  // What it threw is the awaiting code's, who gets it from this promise; the handler only has the promise handled.
  void waiting.catch((error: unknown): boolean => error instanceof EndedWait);
  return waiting;
}

/** Waits for `predicate` to hold (see `lookUntil`). */
function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  what = "what the test waited for",
  options?: WaitOptions,
): Promise<void> {
  return handled(lookUntil(predicate, what, options));
}

/** Rejects when the owner ends. */
function interrupted(owned: Owned, what: string): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    owned.stopping.signal.addEventListener("abort", () => reject(endedError(what, owned.file)), {
      once: true,
    });
  });
}

/** Rejects when the ending is over and `isSettled` still says what is waited for did not come. */
async function endedFirst(ending: Ending, what: string, isSettled: () => boolean): Promise<never> {
  await ending.exited;
  const reason = (await ending.reason()) ?? "the process is over";
  // What came while the output was read still counts: the race has been settled by it, and this one is not read.
  if (isSettled()) {
    return await new Promise<never>(() => undefined);
  }
  throw new Error(`never saw ${what}: ${reason}`);
}

/**
 * What `pending` settles to, saying on stderr what it is waited for if it is still pending after a while, failing
 * at once when its `ending` is over first, and throwing when the test is over.
 */
function awaiting<T>(pending: Promise<T>, what: string, options?: WaitOptions): Promise<T> {
  return handled(settledWith(pending, what, options));
}

async function settledWith<T>(
  pending: Promise<T>,
  what: string,
  options: WaitOptions | undefined,
): Promise<T> {
  const owned = ownedWait();
  const end = noted(what, options);
  let isSettled = false;
  const answered = pending.finally(() => {
    isSettled = true;
  });
  const rivals: Promise<never>[] = [interrupted(owned, what)];
  if (options?.ending !== undefined) {
    rivals.push(endedFirst(options.ending, what, () => isSettled));
  }
  try {
    return await Promise.race([answered, ...rivals]);
  } finally {
    end();
    owned.release();
  }
}

/** Turns of the event loop past what reading a line sent over an in-memory channel takes. */
const READ_TURNS = 20;

/**
 * Lets the translator read what was sent to it over an in-memory channel, where reading it shows Desktop nothing
 * a test could wait for: `agy`'s ACP lines held while no turn is open. It counts turns of the event loop, never time.
 */
async function linesRead(): Promise<void> {
  for (let turn = 0; turn < READ_TURNS; turn += 1) {
    await new Promise<void>((resolve: () => void): void => {
      setImmediate(resolve);
    });
  }
}

export type { Ending, WaitOptions };
export { awaiting, endingOf, linesRead, waitUntil };
