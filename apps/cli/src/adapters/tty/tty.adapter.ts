import { readTerminalSize } from "./tty-dimensions.adapter.ts";
import { createOutputQueue } from "./tty-output.adapter.ts";

/** The signals that end an attach as a detach (`attach/Cli.kt:610,656-667`). */
const DETACH_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const BYTES_PER_KIBIBYTE = 1024;
const HIGH_WATER_KIBIBYTES = 64;
const CLOSED_TTY_CODES: ReadonlySet<string> = new Set([
  "EBADF",
  "ENOTTY",
  "EIO",
  "EPIPE",
  "EINVAL",
  "ENXIO",
  "ENODEV",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
]);

function isClosedTtyError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return CLOSED_TTY_CODES.has(error.code);
  }
  return false;
}

/** What the standard input of a terminal can do: be put in raw mode, and say whether it already was. */
interface RawModeStream {
  readonly isRaw?: boolean | undefined;
  setRawMode(isEnabled: boolean): void;
}

/** A stream raw mode can be set on. Only a terminal's input has `setRawMode`. */
function isRawModeStream(stream: object): stream is RawModeStream {
  return "setRawMode" in stream && typeof stream.setRawMode === "function";
}

/** The stream as one raw mode can be set on, or nothing when it is not a terminal's. */
function rawModeStreamOf(stream: object): RawModeStream | undefined {
  if (isRawModeStream(stream)) {
    return stream;
  }
  return undefined;
}

/** Raw mode of this process's input: entering it, and leaving it for what it was before. */
interface RawModeControl {
  enter(): void;
  exit(): void;
}

function resumeStdin(): void {
  try {
    process.stdin.resume();
  } catch (error: unknown) {
    if (!isClosedTtyError(error)) {
      throw error;
    }
  }
}

function createRawModeControl(isInputTty: boolean): RawModeControl {
  let wasRawMode = false;
  let didEnterRawMode = false;
  return {
    enter(): void {
      if (!isInputTty) {
        return;
      }
      const stdin = rawModeStreamOf(process.stdin);
      if (stdin === undefined || didEnterRawMode) {
        return;
      }
      // An attach that reconnects enters raw mode again while it is still on. The mode to go back to is
      // the one found the first time, or leaving would keep the shell in raw mode.
      wasRawMode = Boolean(stdin.isRaw);
      try {
        stdin.setRawMode(true);
        didEnterRawMode = true;
      } catch (error: unknown) {
        didEnterRawMode = false;
        if (!isClosedTtyError(error)) {
          throw error;
        }
      }
      resumeStdin();
    },

    exit(): void {
      if (!didEnterRawMode) {
        return;
      }
      try {
        rawModeStreamOf(process.stdin)?.setRawMode(wasRawMode);
      } catch (error: unknown) {
        if (!isClosedTtyError(error)) {
          throw error;
        }
      } finally {
        didEnterRawMode = false;
      }
    },
  };
}

/** Hands each read from the keyboard to `handler` as its bytes. Returns the remover. */
function listenToInput(handler: (bytes: Uint8Array) => void): () => void {
  const wrapper = (chunk: unknown): void => {
    if (chunk instanceof Uint8Array) {
      handler(chunk);
    } else {
      // Only a stream someone set an encoding on reads as text, and then the text is already whole.
      handler(new TextEncoder().encode(String(chunk)));
    }
  };
  process.stdin.on("data", wrapper);
  return () => {
    try {
      if (typeof process.stdin.off === "function") {
        process.stdin.off("data", wrapper);
      } else {
        process.stdin.removeListener("data", wrapper);
      }
    } catch (error: unknown) {
      if (!isClosedTtyError(error)) {
        throw error;
      }
    }
  };
}

function listenToResize(handler: () => void): () => void {
  process.on("SIGWINCH", handler);
  return () => {
    try {
      process.off("SIGWINCH", handler);
    } catch (error: unknown) {
      if (!isClosedTtyError(error)) {
        throw error;
      }
    }
  };
}

function listenToDetachSignals(listener: () => void): () => void {
  // Its own function, so removing it takes off only this listener, however many share `listener`.
  const onSignal = (): void => {
    listener();
  };
  for (const signal of DETACH_SIGNALS) {
    process.on(signal, onSignal);
  }
  return () => {
    for (const signal of DETACH_SIGNALS) {
      process.off(signal, onSignal);
    }
  };
}

export interface TerminalDimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface TtyPort {
  readonly isInputTty: boolean;
  readonly isOutputTty: boolean;
  getDimensions(): Promise<TerminalDimensions | undefined>;
  enterRawMode(): void;
  exitRawMode(): void;
  /**
   * Writes `segment` once every segment written before it has reached the terminal. It can still be
   * under way when this returns; a terminal that refuses it at once throws here, and a later refusal
   * ends the process. Returns false once more than `TERMINAL_HIGH_WATER` characters are still on their
   * way: the terminal is behind, and nothing more should be handed over until `drained` resolves.
   */
  writeSegment(segment: string): boolean;
  /**
   * Completion boundary for all output handed over so far, even when `writeSegment` returned true.
   * Resolves after those queued writes reach the terminal or fail; the high-water boolean is no receipt.
   */
  drained(): Promise<void>;
  /**
   * Prints `line` for the operator on stderr, after every segment written before it has reached the
   * terminal, and ahead of every segment written after it, so it never lands inside the seat's output.
   * On a terminal it starts by cancelling any control sequence the seat's output left open, so its
   * text is printed rather than read as the rest of that sequence.
   */
  writeNotice(line: string): void;
  /**
   * Writes `segment` once every segment written before it has reached the terminal, and resolves once
   * it has too, so a line printed on another stream after it comes after it. The last bytes a session
   * owes the terminal go this way. A terminal that is gone is not a failure here: there is nothing
   * left to put back.
   */
  writeLast(segment: string): Promise<void>;
  /**
   * Writes `segment` before returning, for a process that is ending now: a write still under way when
   * it ends is lost with it.
   */
  writeBeforeExit(segment: string): void;
  /**
   * Each read from the keyboard, as the bytes the terminal sent. A read may end inside a character, so
   * nothing here decodes: the session carries the bytes to the seat as they are.
   */
  onInput(handler: (bytes: Uint8Array) => void): () => void;
  onResize(handler: () => void): () => void;
  /**
   * Calls `listener` when the process is told to stop: SIGINT, SIGTERM, or SIGHUP, which a terminal that
   * closes sends. An attach ends on each as a detach, and the seat keeps running. While a listener is on,
   * none of them ends the process by itself. Returns the remover.
   */
  onDetachSignal(listener: () => void): () => void;
}

/**
 * How many characters (UTF-16 code units, not bytes: the queue counts `segment.length`) may be on their way to the
 * terminal before `writeSegment` says it is behind. The attach session then stops reading the daemon until the
 * terminal catches up, so a slow terminal holds the daemon back instead of filling this process's memory
 * (`attach/Attach.kt:242-262`, SAF-R3a). 64 Ki of them is at most 192 KiB of UTF-8 on its way.
 */
export const TERMINAL_HIGH_WATER: number = HIGH_WATER_KIBIBYTES * BYTES_PER_KIBIBYTE;

/**
 * This process's terminal. `sizeFile` names a file holding the terminal's size, for a terminal that
 * cannot say its own: the caller reads it from `SEATD_ATTACH_SIZE_FILE` or `TORAD_ATTACH_SIZE_FILE`.
 */
export function createTtyAdapter(options: { readonly sizeFile?: string | undefined } = {}): TtyPort {
  const isInputTty = Boolean(process.stdin.isTTY);
  const isOutputTty = Boolean(process.stdout.isTTY);
  const rawMode = createRawModeControl(isInputTty);
  const output = createOutputQueue({
    highWater: TERMINAL_HIGH_WATER,
    isErrorTty: Boolean(process.stderr.isTTY),
  });
  return {
    isInputTty,
    isOutputTty,
    ...output,

    getDimensions(): Promise<TerminalDimensions | undefined> {
      return readTerminalSize({ sizeFile: options.sizeFile, isOutputTty });
    },

    enterRawMode(): void {
      rawMode.enter();
    },

    exitRawMode(): void {
      rawMode.exit();
    },

    writeBeforeExit(segment: string): void {
      // Bun has no synchronous write to standard output: `Bun.stdout.write` hands a large segment to
      // the event loop, and a process that ends drops it (probed in a pseudo-terminal: 500 KB written
      // from an exit handler arrived as nothing). `process.stdout.write` to a terminal is written before
      // it returns, behind the writes before it, as probed too (11-bun-native-policy.md: `process` stays
      // for what Bun has no API for).
      process.stdout.write(segment);
    },

    onInput: listenToInput,
    onResize: listenToResize,
    onDetachSignal: listenToDetachSignals,
  };
}
