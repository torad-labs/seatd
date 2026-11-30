import {
  bytesOf,
  describeError,
  EMPTY,
  type FirstLineState,
  joined,
  keepFirstLine,
  lineTextOf,
  NEWLINE,
  type PrefixScanState,
  scanPrefix,
  startsWithBytes,
  toldUserPrefixes,
} from "./pipe-relay-framing.policy.ts";

// 32-pipe-seats.md: copy caller bytes, buffer control lines across swaps, and insert seatd lines only at boundaries.
const encoder = new TextEncoder();

/** Where the program's input goes: its standard input's write end. A write rejects once the program closed it. */
interface RelaySink {
  write(bytes: Uint8Array): void | Promise<void>;
  end(): void | Promise<void>;
}

/** What became of a line put in: written whole, unwritten (closed first), or uncertain (its write failed). */
type Insertion = "written" | "unwritten" | "uncertain" | "replaced";
/**
 * A control line goes on, is taken, or swaps the program. A failed swap closes the relay, every waiting line said
 * unwritten, before `onFailed` is told, so seatd hears which lines were not written before the launcher stops asking.
 */
type ControlDecision = "pass" | "consume" | { swap(): Promise<RelaySink | undefined>; onFailed?(): void };

interface RelayOptions {
  readonly controlPrefixes: readonly string[];
  onControlLine(line: string): ControlDecision;
  onError?(line: string): void;
  isInitLine?(line: string): boolean;
  /** Lines that open with this, from the caller or put in, are user messages: each is told as it goes to the program. */
  readonly userPrefix?: string;
  onUserLine?(): void;
}

interface Waiting {
  readonly bytes: Uint8Array;
  readonly isCurrent: (() => boolean) | undefined;
  settle(insertion: Insertion): void;
}

interface Relay {
  pump(source: AsyncIterable<Uint8Array>): Promise<void>;
  insert(line: string, isCurrent?: () => boolean): Promise<Insertion>;
  isOpen(): boolean;
}

interface RelayState extends PrefixScanState, FirstLineState {
  sink: RelaySink;
  readonly waiting: Waiting[];
  hasFirstLine: boolean;
  isClosed: boolean;
  turn: Promise<void>;
  readonly options: RelayOptions | undefined;
  readonly onError: ((line: string) => void) | undefined;
  readonly prefixBytes: readonly Uint8Array[] | undefined;
  readonly userBytes: readonly Uint8Array[];
  initLine: Uint8Array | undefined;
}

async function inTurn(state: RelayState, step: () => Promise<void>): Promise<void> {
  const previous = state.turn;
  const next = Promise.withResolvers<void>();
  state.turn = next.promise;
  await previous;
  try {
    await step();
  } finally {
    next.resolve();
  }
}

function close(state: RelayState): void {
  state.isClosed = true;
  state.isAtBoundary = false;
  for (const waiting of state.waiting.splice(0)) {
    waiting.settle("unwritten");
  }
}

async function send(state: RelayState, bytes: Uint8Array): Promise<void> {
  if (bytes.length === 0) {
    return;
  }
  try {
    await state.sink.write(bytes);
  } catch (error) {
    close(state);
    throw error;
  }
}

async function putWaiting(state: RelayState): Promise<void> {
  if (!(state.isAtBoundary && state.hasFirstLine)) {
    return;
  }
  const next = state.waiting.shift();
  if (next === undefined) {
    return;
  }
  if (next.isCurrent?.() === false) {
    next.settle("replaced");
    await putWaiting(state);
    return;
  }
  state.isAtBoundary = false;
  try {
    await send(state, next.bytes);
  } catch (error) {
    next.settle("uncertain");
    throw error;
  }
  state.isAtBoundary = true;
  if (state.userBytes.some((prefix) => startsWithBytes(next.bytes, prefix))) {
    state.options?.onUserLine?.();
  }
  next.settle("written");
  await putWaiting(state);
}

async function sendCaller(state: RelayState, bytes: Uint8Array): Promise<void> {
  if (bytes.length === 0) {
    return;
  }
  keepFirstLine(state, bytes);
  state.isAtBoundary = false;
  await send(state, bytes);
  if (bytes.at(-1) === NEWLINE) {
    state.isAtBoundary = true;
    state.hasFirstLine = true;
    await putWaiting(state);
  }
}

function decideControlLine(state: RelayState, options: RelayOptions, text: string): ControlDecision {
  try {
    return options.onControlLine(text);
  } catch (error: unknown) {
    state.onError?.(`seatd-pipe: control line handler failed: ${describeError(error)}`);
    return "pass";
  }
}

async function completeControlLine(state: RelayState, line: Uint8Array): Promise<void> {
  if (state.options === undefined) {
    await sendCaller(state, line);
    return;
  }
  const text = lineTextOf(line);
  if (state.options.isInitLine?.(text) === true) {
    state.initLine = line;
  }
  if (!state.isFirstLineDone) {
    await sendCaller(state, line);
    return;
  }
  const decision = decideControlLine(state, state.options, text);
  if (decision === "pass") {
    await sendCaller(state, line);
    return;
  }
  if (decision === "consume") {
    state.isAtBoundary = true;
    await putWaiting(state);
    return;
  }
  let next: RelaySink | undefined;
  try {
    next = await decision.swap();
  } catch (error) {
    close(state);
    decision.onFailed?.();
    throw error;
  }
  if (next === undefined) {
    await sendCaller(state, line);
    return;
  }
  state.sink = next;
  await send(state, state.initLine ?? joined(state.firstLine ?? []));
  await send(state, line);
  state.isAtBoundary = true;
  state.hasFirstLine = true;
  await putWaiting(state);
}

/** Processes one step of `chunk` from `at`, recursing to the next segment without awaiting inside a loop. */
async function carryFrom(state: RelayState, chunk: Uint8Array, at: number): Promise<void> {
  if (at >= chunk.length || state.isClosed) {
    return;
  }
  if (at === 0 && state.options === undefined && state.waiting.length === 0) {
    await sendCaller(state, chunk);
    return;
  }
  if (state.control !== undefined) {
    const end = chunk.indexOf(NEWLINE, at);
    if (end === -1) {
      state.control = joined([state.control, chunk.subarray(at)]);
      return;
    }
    const line = joined([state.control, chunk.subarray(at, end + 1)]);
    state.control = undefined;
    await completeControlLine(state, line);
    state.isLineStart = true;
    await carryFrom(state, chunk, end + 1);
    return;
  }
  if (state.prefixBytes !== undefined && state.isLineStart) {
    const scanned = scanPrefix(state, state.prefixBytes, chunk, { from: at, marks: state.userBytes });
    if (scanned.flush !== undefined) {
      await sendCaller(state, scanned.flush);
    }
    if (scanned.isMarked === true) {
      state.options?.onUserLine?.();
    }
    await carryFrom(state, chunk, scanned.next);
    return;
  }
  const end = chunk.indexOf(NEWLINE, at);
  let stop = chunk.length;
  if (end !== -1) {
    stop = end + 1;
    state.isLineStart = true;
  }
  await sendCaller(state, chunk.subarray(at, stop));
  await carryFrom(state, chunk, stop);
}

async function pump(state: RelayState, source: AsyncIterable<Uint8Array>): Promise<void> {
  try {
    for await (const chunk of source) {
      if (state.isClosed) {
        return;
      }
      await inTurn(state, () => carryFrom(state, chunk, 0));
    }
  } finally {
    await inTurn(state, async () => {
      const wasOpen = !state.isClosed;
      close(state);
      if (wasOpen) {
        await state.sink.end();
      }
    });
  }
}

function insert(state: RelayState, line: string, isCurrent?: () => boolean): Promise<Insertion> {
  if (state.isClosed) {
    return Promise.resolve("unwritten");
  }
  return new Promise((settle) => {
    state.waiting.push({ bytes: encoder.encode(`${line}\n`), isCurrent, settle });
    void inTurn(state, () => putWaiting(state)).catch((error: unknown) => {
      state.onError?.(`seatd-pipe: relay insert failed: ${describeError(error)}`);
    });
  });
}

function createRelay(sink: RelaySink, options?: RelayOptions, onError?: (line: string) => void): Relay {
  let prefixBytes: readonly Uint8Array[] | undefined;
  let firstLine: Uint8Array[] | undefined;
  if (options !== undefined) {
    prefixBytes = bytesOf(options.controlPrefixes);
    firstLine = [];
  }
  const state: RelayState = {
    sink,
    waiting: [],
    isAtBoundary: true,
    hasFirstLine: false,
    isClosed: false,
    turn: Promise.resolve(),
    options,
    onError: onError ?? options?.onError,
    prefixBytes,
    userBytes: bytesOf(toldUserPrefixes(options)),
    isLineStart: true,
    pending: EMPTY,
    control: undefined,
    firstLine,
    initLine: undefined,
    isFirstLineDone: false,
  };
  return {
    pump: (source: AsyncIterable<Uint8Array>) => pump(state, source),
    insert: (line: string, isCurrent?: () => boolean) => insert(state, line, isCurrent),
    isOpen: (): boolean => !state.isClosed,
  };
}

export type { ControlDecision, Insertion, Relay, RelayOptions, RelaySink };
export { createRelay };
