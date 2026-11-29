import type { TerminalDimensions, TtyPort } from "../adapters/tty/tty.adapter.ts";

/** The grid a terminal has until a test resizes it. */
const DEFAULT_SIZE: TerminalDimensions = { cols: 80, rows: 24 };

/**
 * How long `until` waits before it gives up. A condition that holds returns at once, so this bounds only a failure:
 * 2 s failed on a host loaded near 150, where a daemon's answer and a pane's output take seconds to come round.
 */
const UNTIL_TIMEOUT_MS = 10_000;
/** How long `untilRetrying` gives one attempt to take before it makes another. */
const RETRY_MS = 250;

/** What the terminal takes: the text drawn on it, the lines printed beside it, and how far behind it is. */
interface OutputSide {
  readonly written: string[];
  readonly notices: string[];
  writeSegment(segment: string): boolean;
  drained(): Promise<void>;
  writeNotice(line: string): void;
  writeLast(segment: string): Promise<void>;
  writeBeforeExit(segment: string): void;
  stall(): void;
  catchUp(): void;
  delayOutput(): void;
  completeOutput(): void;
}

/** The receipt edge may lag without crossing the output queue's high-water threshold. */
function createReceipt(onOutput: ((bytes: string) => void) | undefined): {
  write(bytes: string): void;
  completed(): Promise<void>;
  delay(): void;
  complete(): void;
} {
  let pending: { readonly done: Promise<void>; readonly bytes: string[]; resolve(): void } | undefined;
  return {
    write(bytes: string): void {
      if (pending === undefined) {
        onOutput?.(bytes);
      } else {
        pending.bytes.push(bytes);
      }
    },
    completed: (): Promise<void> => pending?.done ?? Promise.resolve(),
    delay(): void {
      if (pending === undefined) {
        const completion = Promise.withResolvers<void>();
        pending = { done: completion.promise, bytes: [], resolve: completion.resolve };
      }
    },
    complete(): void {
      const receipt = pending;
      pending = undefined;
      for (const bytes of receipt?.bytes ?? []) {
        onOutput?.(bytes);
      }
      receipt?.resolve();
    },
  };
}

/** A write the terminal refuses throws `writeError`, as a closed pipe does. Without one, every write is taken. */
function createOutputSide(options: {
  readonly writeError: Error | undefined;
  readonly onOutput: ((bytes: string) => void) | undefined;
}): OutputSide {
  const { writeError, onOutput } = options;
  const receipt = createReceipt(onOutput);
  const written: string[] = [];
  const notices: string[] = [];
  let stalled: { readonly drained: Promise<void>; release(): void } | undefined;
  const drained = async (): Promise<void> => {
    await Promise.all([stalled?.drained, receipt.completed()]);
  };
  return {
    written,
    notices,
    writeSegment(segment: string): boolean {
      if (writeError !== undefined) {
        throw writeError;
      }
      written.push(segment);
      receipt.write(segment);
      return stalled === undefined;
    },
    drained,
    writeNotice(line: string): void {
      notices.push(line);
      receipt.write(`\r\n${line}\r\n`);
    },
    async writeLast(segment: string): Promise<void> {
      await drained();
      if (writeError === undefined) {
        written.push(segment);
        receipt.write(segment);
      }
    },
    writeBeforeExit(segment: string): void {
      if (writeError !== undefined) {
        throw writeError;
      }
      written.push(segment);
      receipt.write(segment);
    },
    stall(): void {
      if (stalled !== undefined) {
        return;
      }
      const stalledDrain = Promise.withResolvers<void>();
      stalled = { drained: stalledDrain.promise, release: stalledDrain.resolve };
    },
    catchUp(): void {
      stalled?.release();
      stalled = undefined;
    },
    delayOutput: receipt.delay,
    completeOutput: receipt.complete,
  };
}

/** A set of listeners that one call reaches all of, each removable by what adding it returned. */
interface ListenerSet {
  readonly size: number;
  add(listener: () => void): () => void;
  emit(): void;
}

function createListenerSet(): ListenerSet {
  const listeners = new Set<() => void>();
  return {
    get size(): number {
      return listeners.size;
    },
    add(listener: () => void): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    emit(): void {
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

/** The operator's keyboard: one reader at a time, and a read is bytes. */
function createKeyboard(): {
  hasReader(): boolean;
  onInput(handler: (bytes: Uint8Array) => void): () => void;
  type(keys: Uint8Array | string): void;
} {
  let inputHandler: ((bytes: Uint8Array) => void) | undefined;
  return {
    hasReader(): boolean {
      return inputHandler !== undefined;
    },
    onInput(handler: (bytes: Uint8Array) => void): () => void {
      inputHandler = handler;
      return (): void => {
        inputHandler = undefined;
      };
    },
    type(keys: Uint8Array | string): void {
      if (typeof keys === "string") {
        inputHandler?.(new TextEncoder().encode(keys));
        return;
      }
      inputHandler?.(keys);
    },
  };
}

/** The operator's terminal for attach tests: the one edge a test may stand in for. */
export interface FakeTerminal extends TtyPort {
  /** Everything the session drew, in order. */
  readonly written: string[];
  /** Every line the session printed for the operator while it ran, in order. */
  readonly notices: string[];
  readonly isRaw: boolean;
  /** True once the session listens for keys. */
  readonly isListening: boolean;
  /** True while the session holds the signals that stop the process, so none of them ends it by itself. */
  readonly isHoldingSignals: boolean;
  /** One read from the keyboard: bytes as a terminal sends them, or text sent as its UTF-8. */
  type(keys: Uint8Array | string): void;
  /** The operator resizes the window: the new size, then the signal that says so. */
  resize(size: TerminalDimensions): void;
  /** The process is told to stop, by SIGINT, SIGTERM or SIGHUP: each reaches the session the same way. */
  signal(): void;
  /**
   * The terminal stops taking output, as a frozen link does. What is written is still recorded, but each
   * write says the terminal is behind, and nothing has drained until `catchUp`.
   */
  stall(): void;
  /** The terminal takes everything it was behind on. */
  catchUp(): void;
  /** Delays terminal receipt while writes still return true, below the queue's high-water threshold. */
  delayOutput(): void;
  /** Delivers queued bytes to the receiver and resolves their completion boundary. */
  completeOutput(): void;
}

export function createFakeTerminal(
  options: {
    readonly size?: TerminalDimensions;
    readonly writeError?: Error;
    /** Bytes reaching the terminal, including the CRLF around a notice as in the real output adapter. */
    onOutput?(bytes: string): void;
  } = {},
): FakeTerminal {
  let size = options.size ?? DEFAULT_SIZE;
  let isRaw = false;
  const output = createOutputSide({ writeError: options.writeError, onOutput: options.onOutput });
  const keyboard = createKeyboard();
  const resizeHandlers = createListenerSet();
  const signalListeners = createListenerSet();
  return {
    isInputTty: true,
    isOutputTty: true,
    written: output.written,
    notices: output.notices,
    get isRaw(): boolean {
      return isRaw;
    },
    get isListening(): boolean {
      return keyboard.hasReader();
    },
    get isHoldingSignals(): boolean {
      return signalListeners.size > 0;
    },
    getDimensions: (): Promise<TerminalDimensions | undefined> => Promise.resolve(size),
    enterRawMode(): void {
      isRaw = true;
    },
    exitRawMode(): void {
      isRaw = false;
    },
    writeSegment: output.writeSegment,
    drained: output.drained,
    writeNotice: output.writeNotice,
    writeLast: output.writeLast,
    writeBeforeExit: output.writeBeforeExit,
    onInput: keyboard.onInput,
    onResize: resizeHandlers.add,
    onDetachSignal(listener: () => void): () => void {
      return signalListeners.add((): void => {
        listener();
      });
    },
    type: keyboard.type,
    resize(next: TerminalDimensions): void {
      size = next;
      resizeHandlers.emit();
    },
    signal: signalListeners.emit,
    stall: output.stall,
    catchUp: output.catchUp,
    delayOutput: output.delayOutput,
    completeOutput: output.completeOutput,
  };
}

/** Waits until `isDone` holds, polling briefly, and fails loudly rather than hanging when it never does. */
export async function until(isDone: () => boolean, label = "the condition"): Promise<void> {
  const deadline = Date.now() + UNTIL_TIMEOUT_MS;
  while (!isDone()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await Bun.sleep(2);
  }
}

/**
 * As `until`, making `attempt` at once and again each `RETRY_MS` while `isDone` does not hold: for input the
 * system rightly drops until it is ready, when no output says the moment it becomes ready.
 */
export async function untilRetrying(
  isDone: () => boolean,
  options: { attempt(): void; readonly label: string },
): Promise<void> {
  let attemptedAt = Number.NEGATIVE_INFINITY;
  await until(() => {
    if (isDone()) {
      return true;
    }
    if (performance.now() - attemptedAt > RETRY_MS) {
      options.attempt();
      attemptedAt = performance.now();
    }
    return false;
  }, options.label);
}
