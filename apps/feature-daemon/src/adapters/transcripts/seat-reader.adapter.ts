import type { SeatName } from "#kernel/seat-name.ts";
import type { ProcessObservation, ProcessOwner } from "./process-observation.types.ts";
import type {
  ReaderAnswer,
  SeatOrder,
  SeatReader,
  SeatReaderDeps,
  TranscriptAsk,
  TranscriptEvidence,
} from "./seat-reader.types.ts";
import { sendBatch } from "./seat-reader-batch.adapter.ts";
import { busySeats, freeReader, handOff } from "./seat-reader-handoff.adapter.ts";
import { launchSeatReader } from "./seat-reader-launch.adapter.ts";
import { isPaused, pauseSeat, withoutPaused } from "./seat-reader-pauses.adapter.ts";
import type { Reader, ReaderState } from "./seat-reader-state.types.ts";
import { queueOrJoin } from "./seat-reader-waiting.adapter.ts";

/*
 * The daemon's seat readers (10-hot-path-and-performance.md, Reading the seats): child processes that make every read
 * of what a seat is doing, so none of them holds the daemon's main loop. The orders asked within one turn of the loop
 * go to one reader as one batch, the seat table with them when one reads a transcript, and an order asked while the
 * same one waits joins it. A reader answers its orders one by one, in order, so its oldest unanswered order is the
 * one it is on. A seat's orders go to one reader at a time, and one on an order for a while hands the orders of other
 * seats behind it to another reader, started when none is free, up to MOST_READERS (seat-reader-handoff.adapter.ts),
 * so a seat whose files are slow keeps at most one reader busy. When one order takes longer than STUCK_MS, its
 * seat's files are taken not to answer: that reader is ended, its other orders go to the rest, and the seat is not
 * read for a pause that doubles each time it happens again. One that answers, but only after SLOW_MS, is paused the
 * same way. Readers keep real time, the time their reads take, whatever clock the daemon's records are stamped by.
 */

/** How long the order a reader is on may take before the reader is taken to be stuck on it. */
const STUCK_MS = 5000;
/** An order answered later than this pauses its seat, as one a reader got stuck on does. */
const SLOW_MS = 2000;
/** How long a new reader may take to be ready before it is ended and another started. */
const START_MS = 60_000;
/** How often the readers' progress is looked at while they have orders. */
const CHECK_MS = 250;
/** How many readers may run at once: one held on each of a few seats whose files do not answer, and one free. */
const MOST_READERS = 4;
/** How long a reader beyond the first may have nothing to do before it is ended. */
const IDLE_MS = 30_000;
/** How long the readers are given to end when the daemon closes. */
const CLOSE_MS = 2000;

/** Ends the reader, and gives the orders whose answers it owed to the others, but for those of a seat now paused. */
function retire(state: ReaderState, reader: Reader): void {
  const index = state.readers.indexOf(reader);
  if (index < 0) {
    return;
  }
  state.readers.splice(index, 1);
  clearTimeout(reader.idle);
  reader.child.kill("SIGKILL");
  const owed = reader.sent.splice(0).filter((pending) => pending.owner === reader);
  for (const pending of owed) {
    pending.owner = undefined;
  }
  state.queued.unshift(...withoutPaused(state, owed));
  scheduleFlush(state);
}

/** After an answer: more orders may now go to a reader, and one with nothing left ends after a while if not alone. */
function afterAnswer(state: ReaderState, reader: Reader): void {
  if (state.queued.length > 0) {
    scheduleFlush(state);
  }
  if (reader.sent.length === 0 && reader.idle === undefined && state.readers.length > 1) {
    reader.idle = setTimeout(() => {
      reader.idle = undefined;
      if (reader.sent.length === 0 && state.readers.length > 1) {
        retire(state, reader);
      }
    }, IDLE_MS);
  }
}

/** The answer to the reader's oldest order, which counts only when the reader still owes it. */
function onOrderAnswer(state: ReaderState, reader: Reader, answer: ReaderAnswer): void {
  const head = reader.sent.shift();
  reader.headSince = performance.now();
  afterAnswer(state, reader);
  if (head?.owner !== reader || answer.kind === "ready" || answer.kind === "runningSession") {
    return;
  }
  head.owner = undefined;
  if (answer.tookMs > SLOW_MS) {
    pauseSeat(state, head.order, answer.tookMs);
    head.settle(answer);
    // The seat's other orders this reader holds would be as slow: they go with the reader, the others to the rest.
    if (reader.sent.some((pending) => pending.owner === reader && pending.order.seat === head.order.seat)) {
      retire(state, reader);
    }
    return;
  }
  if (answer.kind !== "failed") {
    state.pauses.delete(head.order.seat);
  }
  head.settle(answer);
}

function onAnswer(state: ReaderState, reader: Reader, answer: ReaderAnswer): void {
  if (!state.readers.includes(reader)) {
    return;
  }
  if (answer.kind === "ready") {
    reader.isReady = true;
    reader.headSince = performance.now();
    scheduleFlush(state);
    return;
  }
  if (answer.kind === "runningSession") {
    state.deps.recordRunningSession(answer.seat, answer.sessionId, answer.process);
    return;
  }
  onOrderAnswer(state, reader, answer);
}

function onExit(state: ReaderState, reader: Reader): void {
  if (!state.readers.includes(reader)) {
    return;
  }
  const [head] = reader.sent;
  state.deps.logger.error("a seat reader ended on its own; another takes its place", {
    exitCode: reader.child.exitCode,
    signal: reader.child.signalCode,
    seat: head?.order.seat,
  });
  // A reader that died on an order would die on it again: its seat waits out a pause, as a stuck one does.
  if (head !== undefined) {
    pauseSeat(state, head.order, performance.now() - reader.headSince);
  }
  retire(state, reader);
}

function startReader(state: ReaderState): void {
  const now = performance.now();
  let reader: Reader | undefined;
  const child = launchSeatReader(state.deps.launch, {
    onAnswer: (answer: ReaderAnswer): void => {
      if (reader !== undefined) {
        onAnswer(state, reader, answer);
      }
    },
    onExit: (): void => {
      if (reader !== undefined) {
        onExit(state, reader);
      }
    },
  });
  reader = { child, sent: [], isReady: false, startedAt: now, headSince: now, idle: undefined };
  state.readers.push(reader);
  child.send({ kind: "start", homeDir: state.deps.homeDir });
}

/** Ends a reader that is stuck, on one order past STUCK_MS or not ready past START_MS; a held one hands off. */
function checkReader(state: ReaderState, reader: Reader, now: number): void {
  const [head] = reader.sent;
  if (!reader.isReady && now - reader.startedAt > START_MS) {
    state.deps.logger.error("a seat reader did not start in time; another takes its place", {
      waitedMs: now - reader.startedAt,
    });
    retire(state, reader);
    return;
  }
  if (reader.isReady && head !== undefined && now - reader.headSince > STUCK_MS) {
    pauseSeat(state, head.order, now - reader.headSince);
    retire(state, reader);
    return;
  }
  if (handOff(state, reader, now)) {
    scheduleFlush(state);
  }
}

function checkProgress(state: ReaderState): void {
  state.check = undefined;
  if (state.isClosed) {
    return;
  }
  const now = performance.now();
  // The time the daemon's own loop ran late is not the readers': the daemon could not see their answers meanwhile.
  const lateMs = Math.max(0, now - state.checkDueAt);
  for (const reader of [...state.readers]) {
    reader.startedAt += lateMs;
    reader.headSince += lateMs;
    checkReader(state, reader, now);
  }
  if (state.queued.length > 0 || state.readers.some((reader) => reader.sent.length > 0 || !reader.isReady)) {
    armCheck(state);
  }
}

function armCheck(state: ReaderState): void {
  if (state.check === undefined) {
    state.checkDueAt = performance.now() + CHECK_MS;
    state.check = setTimeout(() => checkProgress(state), CHECK_MS);
  }
}

/**
 * Sends the waiting orders to a free reader, but those of a seat a reader holds an order of, which wait for it, and
 * starts another reader when none is free.
 */
function flush(state: ReaderState): void {
  state.flush = undefined;
  if (state.isClosed || state.queued.length === 0) {
    return;
  }
  const busy = busySeats(state);
  const waiting = withoutPaused(state, state.queued.splice(0));
  const batch = waiting.filter((pending) => !busy.has(pending.order.seat));
  let reader: Reader | undefined;
  if (batch.length > 0) {
    reader = freeReader(state, performance.now());
  }
  if (reader === undefined) {
    state.queued.push(...waiting);
    if (
      batch.length > 0 &&
      state.readers.every((each) => each.isReady) &&
      state.readers.length < MOST_READERS
    ) {
      startReader(state);
    }
  } else {
    state.queued.push(...waiting.filter((pending) => busy.has(pending.order.seat)));
    // Every seat's processes first: they wait on no seat's own transcript, as a transcript read can.
    sendBatch(state, reader, [
      ...batch.filter((pending) => pending.order.kind === "processes"),
      ...batch.filter((pending) => pending.order.kind === "transcript"),
    ]);
  }
  armCheck(state);
}

function scheduleFlush(state: ReaderState): void {
  if (state.flush === undefined && !state.isClosed) {
    state.flush = setTimeout(() => flush(state), 0);
  }
}

function ask(state: ReaderState, order: SeatOrder): Promise<ReaderAnswer | undefined> {
  if (state.isClosed || isPaused(state, order.seat)) {
    return Promise.resolve(undefined);
  }
  return new Promise<ReaderAnswer | undefined>((resolve) => {
    queueOrJoin(state, order, resolve);
    scheduleFlush(state);
  });
}

async function close(state: ReaderState): Promise<void> {
  state.isClosed = true;
  for (const timer of [state.flush, state.check]) {
    clearTimeout(timer);
  }
  const readers = state.readers.splice(0);
  const owed = readers.flatMap((reader) =>
    reader.sent.splice(0).filter((pending) => pending.owner === reader),
  );
  for (const pending of [...state.queued.splice(0), ...owed]) {
    pending.settle(undefined);
  }
  for (const reader of readers) {
    clearTimeout(reader.idle);
    reader.child.kill("SIGKILL");
  }
  await Promise.race([Promise.all(readers.map((reader) => reader.child.exited)), Bun.sleep(CLOSE_MS)]);
}

function createSeatReader(deps: SeatReaderDeps): SeatReader {
  const state: ReaderState = {
    deps,
    readers: [],
    queued: [],
    pauses: new Map(),
    flush: undefined,
    check: undefined,
    checkDueAt: 0,
    isClosed: false,
  };
  return {
    processes: async (
      seat: SeatName,
      request: { readonly owner: ProcessOwner; readonly isFresh: boolean },
    ): Promise<ProcessObservation | undefined> => {
      const answer = await ask(state, {
        kind: "processes",
        seat,
        owner: request.owner,
        isFresh: request.isFresh,
      });
      if (answer?.kind !== "processes") {
        return undefined;
      }
      return answer.observation;
    },
    transcript: async (
      seat: SeatName,
      transcriptAsk: TranscriptAsk,
    ): Promise<TranscriptEvidence | undefined> => {
      const answer = await ask(state, { kind: "transcript", seat, ask: transcriptAsk });
      if (answer?.kind !== "transcript") {
        return undefined;
      }
      return answer.evidence;
    },
    close: (): Promise<void> => close(state),
  };
}

export { createSeatReader };
