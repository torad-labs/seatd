import { escapeControls } from "../../cli/terminal-safe.policy.ts";

/** One of the process's two output streams, as `Bun.stdout` or `Bun.stderr`. */
type OutputStream = "stdout" | "stderr";

/** The writes that are under way: the last to settle, and how many there are and how big. */
interface WriteState {
  /** Settles once every write handed over so far has reached the terminal or failed. It never rejects. */
  writesDone: Promise<void>;
  writesUnderWay: number;
  /** Characters handed over and not yet written: what a stalled terminal costs this process. */
  charactersUnderWay: number;
}

/** CAN: ends any escape or control sequence in progress, from any state, and prints nothing (ECMA-48). */
const CANCEL_SEQUENCE = "\u0018";
const CLOSED_STREAM_CODES: ReadonlySet<string> = new Set([
  "EPIPE",
  "EBADF",
  "EIO",
  "ECONNRESET",
  "ENOTTY",
  "ENXIO",
  "ENODEV",
  "ERR_STREAM_DESTROYED",
]);

function isClosedStreamError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return CLOSED_STREAM_CODES.has(error.code);
  }
  return false;
}

function bunStreamOf(stream: OutputStream): typeof Bun.stdout {
  if (stream === "stdout") {
    return Bun.stdout;
  }
  return Bun.stderr;
}

/** Hands `segment` to the stream. A write the stream refuses at once throws here. */
function startStreamWrite(stream: OutputStream, segment: string): Promise<unknown> {
  return Promise.resolve(bunStreamOf(stream).write(segment));
}

/** Counts `write` among the writes under way until it settles, and makes it the last of them. */
function follow(state: WriteState, write: Promise<void>, characters: number): void {
  state.writesUnderWay += 1;
  state.charactersUnderWay += characters;
  state.writesDone = write.finally(() => {
    state.writesUnderWay -= 1;
    state.charactersUnderWay -= characters;
  });
}

/**
 * Starts the write of `segment` on standard output after the ones before it. With nothing under way the
 * write starts now, so a terminal that refuses it at once throws here.
 */
function startInOrder(state: WriteState, segment: string): Promise<unknown> {
  if (state.writesUnderWay === 0) {
    return startStreamWrite("stdout", segment);
  }
  return state.writesDone.then(() => startStreamWrite("stdout", segment));
}

/** Ends the process with `error`, from a turn of its own, for a write that failed after its caller moved on. */
function failLater(error: unknown): void {
  queueMicrotask(() => {
    throw error;
  });
}

/** The line as the operator's terminal gets it: after a cancel when the terminal is one, so a sequence left open ends. */
function noticeText(line: string, isErrorTty: boolean): string {
  const safe = escapeControls(line);
  if (isErrorTty) {
    return `${CANCEL_SEQUENCE}\r\n${safe}\r\n`;
  }
  return `${safe}\n`;
}

/** The writes of this process's terminal: every one waits for the ones before it, so none overtakes another. */
export interface OutputQueue {
  writeSegment(segment: string): boolean;
  /** Snapshot of actual queued-write completion, independent of the high-water threshold. */
  drained(): Promise<void>;
  writeNotice(line: string): void;
  writeLast(segment: string): Promise<void>;
}

/**
 * The output queue. `writeSegment` says false once more than `highWater` characters are still on their way.
 * `isErrorTty` is whether notices go to a terminal, which they then start by cancelling a sequence left open.
 */
export function createOutputQueue(options: {
  readonly highWater: number;
  readonly isErrorTty: boolean;
}): OutputQueue {
  const state: WriteState = { writesDone: Promise.resolve(), writesUnderWay: 0, charactersUnderWay: 0 };
  return {
    writeSegment(segment: string): boolean {
      // A write waits for the ones before it. `Bun.stdout.write` returns before a large segment has
      // left, and a short one written after it can reach the terminal first (probed in a
      // pseudo-terminal: a short write landed ahead of all of a 300 KB one, and not of a 100 KB one).
      const written = startInOrder(state, segment);
      follow(
        state,
        written.then(() => undefined, failLater),
        segment.length,
      );
      return state.charactersUnderWay <= options.highWater;
    },

    drained(): Promise<void> {
      return state.writesDone;
    },

    writeNotice(line: string): void {
      // A line on stderr can overtake a write still under way on stdout, so it waits for them too.
      const notice = noticeText(line, options.isErrorTty);
      const written = state.writesDone
        .then(() => startStreamWrite("stderr", notice))
        .then(
          () => undefined,
          (error: unknown): void => {
            // A notice nobody can read because stderr is gone is not worth ending the attach for.
            if (!isClosedStreamError(error)) {
              failLater(error);
            }
          },
        );
      follow(state, written, notice.length);
    },

    async writeLast(segment: string): Promise<void> {
      const written = state.writesDone
        .then(() => startStreamWrite("stdout", segment))
        .then(
          () => undefined,
          (error: unknown): void => {
            // The terminal is gone: there is nothing left to put back.
            if (!isClosedStreamError(error)) {
              throw error;
            }
          },
        );
      follow(state, written, segment.length);
      await written;
    },
  };
}
