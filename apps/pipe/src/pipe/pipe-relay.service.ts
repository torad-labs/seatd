import { isUserFrameLine, type ReplayStore } from "./pipe-control-replay.policy.ts";
import type { Insertion, Relay, RelayOptions, RelaySink } from "./pipe-relay.types.ts";
import {
  applyBufferedStep,
  controlHostOf as buildControlHost,
  completeControlLine,
  type RelayControlHost,
} from "./pipe-relay-control.service.ts";
import {
  bytesOf,
  describeError,
  EMPTY,
  type FirstLineState,
  joined,
  keepFirstLine,
  lineTextOf,
  NEWLINE,
  nextPlainSegment,
  type PrefixScanState,
  scanPrefix,
  startsJsonObjectMidLine,
  startsWithBytes,
  stepBufferedLine,
  toldUserPrefixes,
} from "./pipe-relay-framing.policy.ts";

// 32-pipe-seats.md: copy caller bytes, buffer control lines across swaps, and insert seatd lines only at boundaries.
const encoder = new TextEncoder();

interface Waiting {
  readonly bytes: Uint8Array;
  readonly isCurrent: (() => boolean) | undefined;
  readonly isControl?: true | undefined;
  settle(insertion: Insertion): void;
}

interface RelayState extends PrefixScanState, FirstLineState, ReplayStore {
  sink: RelaySink;
  readonly waiting: Waiting[];
  hasFirstLine: boolean;
  isClosed: boolean;
  turn: Promise<void>;
  readonly options: RelayOptions | undefined;
  readonly onError: ((line: string) => void) | undefined;
  readonly prefixBytes: readonly Uint8Array[] | undefined;
  readonly userBytes: readonly Uint8Array[];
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

async function runWaitingControl(state: RelayState, next: Waiting): Promise<void> {
  try {
    await completeControlLine(controlHostOf(state), next.bytes);
  } catch (error) {
    next.settle("uncertain");
    throw error;
  }
  state.isAtBoundary = true;
  next.settle("written");
  await putWaiting(state);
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
  if (next.isControl === true) {
    await runWaitingControl(state, next);
    return;
  }
  try {
    await send(state, next.bytes);
  } catch (error) {
    next.settle("uncertain");
    throw error;
  }
  state.isAtBoundary = true;
  const isUserLine =
    state.userBytes.some((prefix) => startsWithBytes(next.bytes, prefix)) ||
    (state.options?.onUserLine !== undefined && isUserFrameLine(lineTextOf(next.bytes)));
  if (isUserLine) {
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

/** Puts a held line that waited back in line, after what is already waiting, to be decided again in its turn. */
function requeue(state: RelayState, line: Uint8Array): void {
  if (state.isClosed) {
    return;
  }
  state.waiting.push({ bytes: line, isCurrent: undefined, isControl: true, settle: (): void => undefined });
  void inTurn(state, () => putWaiting(state)).catch((error: unknown) => {
    state.onError?.(`seatd-pipe: a held line could not be put back in: ${describeError(error)}`);
  });
}

function controlHostOf(state: RelayState): RelayControlHost {
  return buildControlHost(state, {
    close: (): void => close(state),
    send: (bytes: Uint8Array): Promise<void> => send(state, bytes),
    sendCaller: (bytes: Uint8Array): Promise<void> => sendCaller(state, bytes),
    putWaiting: (): Promise<void> => putWaiting(state),
    requeue: (line: Uint8Array): void => requeue(state, line),
  });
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
  const buffered = stepBufferedLine(state, chunk, at);
  if (buffered !== undefined) {
    await applyBufferedStep(controlHostOf(state), buffered);
    await carryFrom(state, chunk, buffered.next);
    return;
  }
  if (state.prefixBytes !== undefined && state.isLineStart) {
    const scanned = scanPrefix(state, state.prefixBytes, chunk, { from: at, marks: state.userBytes });
    if (scanned.flush !== undefined) {
      if (startsJsonObjectMidLine(scanned.flush, scanned.isMarked)) {
        state.sniff = scanned.flush;
        state.isAtBoundary = false;
      } else {
        await sendCaller(state, scanned.flush);
      }
    }
    if (scanned.isMarked === true) {
      state.options?.onUserLine?.();
    }
    await carryFrom(state, chunk, scanned.next);
    return;
  }
  const segment = nextPlainSegment(state, chunk, at);
  await sendCaller(state, segment.bytes);
  await carryFrom(state, chunk, segment.next);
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
      if (wasOpen) {
        const trailing = [state.pending, state.control, state.sniff].filter(
          (part): part is Uint8Array => part !== undefined && part.length > 0,
        );
        state.pending = EMPTY;
        state.control = undefined;
        state.sniff = undefined;
        if (trailing.length > 0) {
          await sendCaller(state, joined(trailing));
        }
      }
      close(state);
      if (wasOpen) {
        await state.sink.end();
      }
    });
  }
}

function enqueueWaiting(
  state: RelayState,
  line: string,
  options?: { readonly isCurrent?: (() => boolean) | undefined; readonly isControl?: true | undefined },
): Promise<Insertion> {
  if (state.isClosed) {
    return Promise.resolve("unwritten");
  }
  return new Promise((settle) => {
    state.waiting.push({
      bytes: encoder.encode(`${line}\n`),
      isCurrent: options?.isCurrent,
      ...(options?.isControl === true && { isControl: true }),
      settle,
    });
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
    sniff: undefined,
    firstLine,
    initLine: undefined,
    postInitLines: new Map(),
    isFirstLineDone: false,
  };
  return {
    pump: (source: AsyncIterable<Uint8Array>) => pump(state, source),
    insert: (line: string, isCurrent?: () => boolean) => enqueueWaiting(state, line, { isCurrent }),
    insertControl: (line: string, isCurrent?: () => boolean) =>
      enqueueWaiting(state, line, { isCurrent, isControl: true }),
    isOpen: (): boolean => !state.isClosed,
    hasFirstLine: (): boolean => state.hasFirstLine,
  };
}

export type {
  ControlDecision,
  Insertion,
  Relay,
  RelayOptions,
  RelaySink,
} from "./pipe-relay.types.ts";
export { createRelay };
