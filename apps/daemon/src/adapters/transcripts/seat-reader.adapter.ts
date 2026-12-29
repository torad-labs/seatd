import type { SeatProcessObservation } from "#features/seats/seat-process-inspection.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ProcessOwner } from "./process-observation.types.ts";
import type {
  ReaderAnswer,
  ReaderProcess,
  SeatOrder,
  SeatReader,
  SeatReaderDeps,
  TranscriptAsk,
  TranscriptEvidence,
} from "./seat-reader.types.ts";
import {
  armReaderCheck,
  clearTimer,
  closeReaders,
  recordStartupFailure,
  retireReader,
  sendBatch,
} from "./seat-reader-batch.adapter.ts";
import { busySeats, freeReader } from "./seat-reader-handoff.adapter.ts";
import { isPaused, pauseSeat, withoutPaused } from "./seat-reader-pauses.adapter.ts";
import type { Reader, ReaderState } from "./seat-reader-state.types.ts";
import { queueOrJoin } from "./seat-reader-waiting.adapter.ts";

/*
 * The daemon's seat readers (docs/architecture.md, Reading the seats): child processes that make every read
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

/** An order answered later than this pauses its seat, as one a reader got stuck on does. */
const SLOW_MS = 2000;
/** How many readers may run at once: one held on each of a few seats whose files do not answer, and one free. */
const MOST_READERS = 4;
/** How long a reader beyond the first may have nothing to do before it is ended. */
const IDLE_MS = 30_000;

function retire(state: ReaderState, reader: Reader): void {
  retireReader(state, reader, () => scheduleFlush(state));
}

/** After an answer: more orders may now go to a reader, and one with nothing left ends after a while if not alone. */
function afterAnswer(state: ReaderState, reader: Reader): void {
  if (state.queued.length > 0) {
    scheduleFlush(state);
  }
  if (reader.sent.length === 0 && reader.idle === undefined && state.readers.length > 1) {
    reader.idle = state.deps.clock.setTimer(IDLE_MS, () => {
      reader.idle = undefined;
      try {
        if (reader.sent.length === 0 && state.readers.length > 1) {
          retire(state, reader);
        }
      } catch (error) {
        state.deps.logger.error("seat reader idle retirement threw", { error });
      }
    });
  }
}

/** The answer to the reader's oldest order, which counts only when the reader still owes it. */
function onOrderAnswer(state: ReaderState, reader: Reader, answer: ReaderAnswer): void {
  const head = reader.sent.shift();
  reader.headSince = state.deps.clock.monotonicMs();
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
    reader.headSince = state.deps.clock.monotonicMs();
    state.startupFailures = 0;
    state.nextStartAt = 0;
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
  if (!reader.isReady) {
    recordStartupFailure(state);
  }
  // A reader that died on an order would die on it again: its seat waits out a pause, as a stuck one does.
  if (head !== undefined) {
    pauseSeat(state, head.order, state.deps.clock.monotonicMs() - reader.headSince);
  }
  retire(state, reader);
}

function startReader(state: ReaderState): void {
  const now = state.deps.clock.monotonicMs();
  let reader: Reader | undefined;
  let child: ReaderProcess;
  try {
    child = state.deps.start({
      onAnswer: (answer: ReaderAnswer): void => {
        if (reader === undefined) {
          return;
        }
        try {
          onAnswer(state, reader, answer);
        } catch (error) {
          state.deps.logger.error("handling a seat reader IPC answer threw", { error });
        }
      },
      onExit: (): void => {
        if (reader === undefined) {
          return;
        }
        try {
          onExit(state, reader);
        } catch (error) {
          state.deps.logger.error("handling a seat reader exit threw", { error });
        }
      },
    });
  } catch (error) {
    state.deps.logger.error("launching a seat reader failed; backing off before retry", { error });
    recordStartupFailure(state);
    scheduleFlush(state);
    return;
  }
  reader = { child, sent: [], isReady: false, startedAt: now, headSince: now, idle: undefined };
  state.readers.push(reader);
  try {
    child.send({
      kind: "start",
      homeDir: state.deps.homeDir,
      ...(state.deps.containment !== undefined && { containment: state.deps.containment }),
    });
  } catch (error) {
    state.deps.logger.error("sending start message to a seat reader failed; retiring reader", { error });
    recordStartupFailure(state);
    retire(state, reader);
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
    reader = freeReader(state, state.deps.clock.monotonicMs());
  }
  if (reader === undefined) {
    state.queued.push(...waiting);
    if (
      batch.length > 0 &&
      state.readers.every((each) => each.isReady) &&
      state.readers.length < MOST_READERS
    ) {
      const waitMs = state.nextStartAt - state.deps.clock.monotonicMs();
      if (waitMs > 0) {
        scheduleFlush(state, waitMs);
      } else {
        startReader(state);
      }
    }
  } else {
    state.queued.push(...waiting.filter((pending) => busy.has(pending.order.seat)));
    // Every seat's processes first: they wait on no seat's own transcript, as a transcript read can.
    const isSent = sendBatch(state, reader, [
      ...batch.filter((pending) => pending.order.kind === "processes"),
      ...batch.filter((pending) => pending.order.kind === "transcript"),
    ]);
    if (!isSent) {
      retire(state, reader);
    }
  }
  armReaderCheck(state, () => scheduleFlush(state));
}

/**
 * Arms the flush `delayMs` from now, or sooner when one is already armed for later: a reader that is free now is sent
 * its orders at once, whatever a failed start's backoff has a new reader wait for (`flush` waits that out itself).
 */
function scheduleFlush(state: ReaderState, delayMs = 0): void {
  if (state.isClosed) {
    return;
  }
  const waitMs = Math.max(0, delayMs);
  const dueAt = state.deps.clock.monotonicMs() + waitMs;
  if (state.flush !== undefined) {
    if (state.flushDueAt <= dueAt) {
      return;
    }
    clearTimer(state, state.flush);
  }
  state.flushDueAt = dueAt;
  state.flush = state.deps.clock.setTimer(waitMs, () => {
    try {
      flush(state);
    } catch (error) {
      state.deps.logger.error("flushing seat reader orders threw", { error });
    }
  });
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

function createSeatReader(deps: SeatReaderDeps): SeatReader {
  const state: ReaderState = {
    deps,
    readers: [],
    queued: [],
    pauses: new Map(),
    flush: undefined,
    flushDueAt: 0,
    check: undefined,
    checkDueAt: 0,
    startupFailures: 0,
    nextStartAt: 0,
    isClosed: false,
  };
  return {
    processes: async (
      seat: SeatName,
      request: { readonly owner: ProcessOwner; readonly isFresh: boolean },
    ): Promise<SeatProcessObservation | undefined> => {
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
    close: (): Promise<void> => closeReaders(state),
  };
}

export { createSeatReader };
