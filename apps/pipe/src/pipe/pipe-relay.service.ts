import { isUserFrameLine, type ReplayStore } from "./pipe-control-replay.policy.ts";
import { createKeptLines } from "./pipe-kept-lines.policy.ts";
import type { Insertion, Relay, RelayOptions, RelaySink } from "./pipe-relay.types.ts";
import {
  applyBufferedStep,
  completeControlLine,
  type RelayControlHost,
} from "./pipe-relay-control.service.ts";
import {
  bytesOf,
  EMPTY,
  joined,
  lineTextOf,
  NEWLINE,
  nextPlainSegment,
  type PrefixScanState,
  scanPrefix,
  sniffLimitOf,
  startSniff,
  startsJsonObjectMidLine,
  stepBufferedLine,
} from "./pipe-relay-framing.policy.ts";
import {
  awaitFirstLine,
  close,
  deferUntil,
  enqueue,
  hasPendingInput,
  inTurn,
  noteFirstLine,
  send,
  takeReady,
  type Waiting,
  type WaitingQueue,
  withdrawHeld,
  writeWaiting,
} from "./pipe-relay-waiting.service.ts";

const encoder = new TextEncoder();
const FINAL_LF = /\n$/u;

interface RelayState extends PrefixScanState, ReplayStore, WaitingQueue {
  isFirstLineDone: boolean;
  hasFirstLine: boolean;
  readonly prefixBytes: readonly Uint8Array[] | undefined;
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
  const next = takeReady(state, state.hasFirstLine);
  if (next === undefined) {
    return;
  }
  if (next.isCurrent?.() === false) {
    next.settle("replaced");
    await putWaiting(state);
    return;
  }
  if (next.isControl === true) {
    state.isAtBoundary = false;
    await runWaitingControl(state, next);
    return;
  }
  const text = lineTextOf(next.bytes);
  const isUserLine =
    (next.admit !== undefined || state.options?.onUserLine !== undefined) && isUserFrameLine(text);
  // A user message seatd put in is never read as the caller's, a clear among them, and cannot pass one waiting.
  const whyItWaits = state.options?.whyUserLinesWait?.();
  if (isUserLine && whyItWaits !== undefined) {
    next.settle({ handedBack: whyItWaits });
    await putWaiting(state);
    return;
  }
  let user: string | undefined;
  if (isUserLine) {
    user = text;
  }
  state.isAtBoundary = false;
  try {
    const outcome = await writeWaiting(state, next, user);
    next.settle(outcome);
    if (outcome === "uncertain") {
      return;
    }
  } catch (error) {
    next.settle("uncertain");
    throw error;
  }
  state.isAtBoundary = !state.isClosed;
  await putWaiting(state);
}

async function sendCaller(state: RelayState, bytes: Uint8Array, marker?: Uint8Array): Promise<void> {
  if (bytes.length === 0) {
    return;
  }
  state.isFirstLineDone ||= bytes.includes(NEWLINE);
  state.isAtBoundary = false;
  let outcome: "written" | "failed";
  if (marker === undefined) {
    outcome = await send(state, bytes);
  } else {
    outcome = await send(state, joined([marker, bytes]));
  }
  if (bytes.at(-1) === NEWLINE) {
    state.isAtBoundary = true;
    if (outcome === "written") {
      state.hasFirstLine = true;
      noteFirstLine(state);
    }
    await putWaiting(state);
  }
}

function controlHostOf(state: RelayState): RelayControlHost {
  return {
    state,
    close: (): void => close(state),
    preparing: (line: Uint8Array | undefined): void => {
      state.preparing = line;
    },
    isClosed: (): boolean => state.isClosed,
    send: async (bytes: Uint8Array): Promise<void> => {
      await send(state, bytes);
    },
    sendCaller: (bytes: Uint8Array, marker?: Uint8Array): Promise<void> => sendCaller(state, bytes, marker),
    putWaiting: (): Promise<void> => putWaiting(state),
    holdUntil: (line: Uint8Array, wait: Promise<unknown>): void =>
      deferUntil(state, line, wait, () => putWaiting(state)),
    withdrawHeld: (answers: (line: string) => boolean): void => withdrawHeld(state, answers),
    noteFirstLine: (): void => noteFirstLine(state),
  };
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
  const buffered = stepBufferedLine(state, chunk, { at, sniffLimit: sniffLimitOf(state.options) });
  if (buffered !== undefined) {
    await applyBufferedStep(controlHostOf(state), buffered);
    await carryFrom(state, chunk, buffered.next);
    return;
  }
  if (state.prefixBytes !== undefined && state.isLineStart) {
    const scanned = scanPrefix(state, state.prefixBytes, chunk, at);
    if (scanned.flush !== undefined) {
      if (startsJsonObjectMidLine(scanned.flush)) {
        startSniff(state, scanned.flush);
        // Nothing of a held line has reached the program, whose input is at a line's end: a line waiting for one, such
        // as a clear its turn's end let go, goes on now rather than after a held line that may be long in coming.
        state.isAtBoundary = true;
        await putWaiting(state);
      } else {
        await sendCaller(state, scanned.flush);
      }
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
        const trailing = joined([state.pending, ...(state.control ?? []), ...(state.sniff ?? [])]);
        state.pending = EMPTY;
        state.control = undefined;
        state.sniff = undefined;
        state.sniffLength = 0;
        await sendCaller(state, trailing);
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
  options?: Pick<Waiting, "isCurrent" | "isControl" | "isManaged" | "admit">,
): Promise<Insertion> {
  if (state.isClosed) {
    return Promise.resolve("unwritten");
  }
  return new Promise((settle) => {
    const next: Waiting = {
      bytes: encoder.encode(`${line}\n`),
      isManaged: options?.isManaged,
      admit: options?.admit,
      isCurrent: options?.isCurrent,
      ...(options?.isControl === true && { isControl: true }),
      settle,
    };
    enqueue(state, next, () => putWaiting(state));
  });
}

function createRelay(sink: RelaySink, options?: RelayOptions, onError?: (line: string) => void): Relay {
  let prefixBytes: readonly Uint8Array[] | undefined;
  if (options !== undefined) {
    prefixBytes = bytesOf(options.controlPrefixes);
  }
  const state: RelayState = {
    sink,
    waiting: [],
    deferred: new Set(),
    firstLineWaiters: new Set(),
    isAtBoundary: true,
    hasFirstLine: false,
    isClosed: false,
    isTerminal: false,
    turn: Promise.resolve(),
    options,
    onError,
    prefixBytes,
    isLineStart: true,
    pending: EMPTY,
    control: undefined,
    sniff: undefined,
    sniffLength: 0,
    initLine: undefined,
    postInitLines: createKeptLines(),
    isFirstLineDone: false,
  };
  return {
    pump: (source: AsyncIterable<Uint8Array>) => pump(state, source),
    insert: (line: string, isCurrent?: () => boolean) => enqueueWaiting(state, line, { isCurrent }),
    insertManaged: (line: string, isCurrent?: () => boolean) =>
      enqueueWaiting(state, line.replace(FINAL_LF, ""), { isCurrent, isManaged: true }),
    insertControl: (line: string, isCurrent?: () => boolean) =>
      enqueueWaiting(state, line, { isCurrent, isControl: true }),
    stop: (): void => {
      state.isTerminal = true;
      close(state);
    },
    isOpen: (): boolean => !state.isClosed,
    insertDaemon: (...[line, admission]: Parameters<Relay["insertDaemon"]>) =>
      enqueueWaiting(state, line, admission),
    hasPendingInput: (): boolean =>
      hasPendingInput(state) || state.pending.length > 0 || state.sniff !== undefined,
    hasFirstLine: (): boolean => state.hasFirstLine,
    waitForFirstLine: (waitOptions?: { readonly signal?: AbortSignal | undefined }): Promise<boolean> =>
      awaitFirstLine(state, waitOptions?.signal),
  };
}

export type { ControlDecision, Insertion, Relay, RelayOptions, RelaySink } from "./pipe-relay.types.ts";
export { createRelay };
