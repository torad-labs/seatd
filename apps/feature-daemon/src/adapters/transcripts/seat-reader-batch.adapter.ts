import type { TimerId } from "#kernel/clock.port.ts";
import type { ReaderProcess, SeatTable } from "./seat-reader.types.ts";
import { handOff } from "./seat-reader-handoff.adapter.ts";
import { pauseSeat, withoutPaused } from "./seat-reader-pauses.adapter.ts";
import type { Pending, Reader, ReaderState } from "./seat-reader-state.types.ts";

/*
 * How a batch of orders reaches one of the daemon's seat readers (seat-reader.adapter.ts): the reader is told the
 * seat table when a transcript is read, and is owed each order's answer from then on. Also holds child retirement,
 * startup backoff, progress checks and shutdown cleanup so the main reader coordinator stays concise.
 */

/** How long the order a reader is on may take before the reader is taken to be stuck on it. */
const STUCK_MS = 5000;
/** How long a new reader may take to be ready before it is ended and another started. */
const START_MS = 60_000;
/** How often the readers' progress is looked at while they have orders. */
const CHECK_MS = 250;
/** How long the readers are given to end when the daemon closes. */
const CLOSE_MS = 2000;
/** Initial backoff after a seat reader crashes before becoming ready, doubling up to the ceiling. */
const INITIAL_START_BACKOFF_MS = 250;
const MAX_START_BACKOFF_MS = 10_000;
const START_BACKOFF_FACTOR = 2;

function killChildSafely(state: ReaderState, child: ReaderProcess): void {
  try {
    child.kill("SIGKILL");
  } catch (error) {
    state.deps.logger.warn("killing a seat reader child threw", { error: String(error) });
  }
}

function clearTimer(state: ReaderState, timer: TimerId | undefined): void {
  if (timer !== undefined) {
    state.deps.clock.clearTimer(timer);
  }
}

/** Ends the wait that would retire the reader for having nothing to do. */
function clearIdle(state: ReaderState, reader: Reader): void {
  clearTimer(state, reader.idle);
  reader.idle = undefined;
}

function recordStartupFailure(state: ReaderState): void {
  state.startupFailures += 1;
  const delayMs = Math.min(
    MAX_START_BACKOFF_MS,
    INITIAL_START_BACKOFF_MS * START_BACKOFF_FACTOR ** (state.startupFailures - 1),
  );
  state.nextStartAt = state.deps.clock.monotonicMs() + delayMs;
}

/** Ends the reader and returns its owed non-paused orders to the queue. */
function retireReader(state: ReaderState, reader: Reader, onRequeue: () => void): void {
  const index = state.readers.indexOf(reader);
  if (index < 0) {
    return;
  }
  state.readers.splice(index, 1);
  clearIdle(state, reader);
  killChildSafely(state, reader.child);
  const owed = reader.sent.splice(0).filter((pending) => pending.owner === reader);
  for (const pending of owed) {
    pending.owner = undefined;
  }
  state.queued.unshift(...withoutPaused(state, owed));
  onRequeue();
}

async function closeReaders(state: ReaderState): Promise<void> {
  state.isClosed = true;
  for (const timer of [state.flush, state.check]) {
    clearTimer(state, timer);
  }
  const readers = state.readers.splice(0);
  const owed = readers.flatMap((reader) =>
    reader.sent.splice(0).filter((pending) => pending.owner === reader),
  );
  for (const pending of [...state.queued.splice(0), ...owed]) {
    pending.settle(undefined);
  }
  for (const reader of readers) {
    clearIdle(state, reader);
    killChildSafely(state, reader.child);
  }
  await Promise.race([Promise.allSettled(readers.map((reader) => reader.child.exited)), Bun.sleep(CLOSE_MS)]);
}

/** The batch a reader is sent, with the table its transcript orders need. Returns false if IPC send failed. */
function sendBatch(state: ReaderState, reader: Reader, batch: readonly Pending[]): boolean {
  let orders = batch;
  let table: SeatTable | undefined;
  const asked = orders
    .filter((pending) => pending.order.kind === "transcript")
    .map((pending) => pending.order.seat);
  if (asked.length > 0) {
    try {
      table = state.deps.tableOf(asked);
    } catch (error) {
      state.deps.logger.warn("the seat table could not be read; transcripts are not read this time", {
        error,
      });
      for (const pending of orders.filter((each) => each.order.kind === "transcript")) {
        pending.settle(undefined);
      }
      orders = orders.filter((each) => each.order.kind !== "transcript");
    }
  }
  if (orders.length === 0) {
    return true;
  }
  if (reader.sent.length === 0) {
    reader.headSince = state.deps.clock.monotonicMs();
  }
  clearIdle(state, reader);
  for (const pending of orders) {
    pending.owner = reader;
  }
  reader.sent.push(...orders);
  try {
    reader.child.send({ kind: "read", table, orders: orders.map((pending) => pending.order) });
    return true;
  } catch (error) {
    state.deps.logger.error("sending orders to a seat reader threw; retiring reader", { error });
    return false;
  }
}

/** Ends a reader that is stuck, on one order past STUCK_MS or not ready past START_MS; a held one hands off. */
function checkReader(
  state: ReaderState,
  reader: Reader,
  options: { readonly now: number; onFlush(): void },
): void {
  const [head] = reader.sent;
  if (!reader.isReady && options.now - reader.startedAt > START_MS) {
    state.deps.logger.error("a seat reader did not start in time; another takes its place", {
      waitedMs: options.now - reader.startedAt,
    });
    recordStartupFailure(state);
    retireReader(state, reader, options.onFlush);
    return;
  }
  if (reader.isReady && head !== undefined && options.now - reader.headSince > STUCK_MS) {
    pauseSeat(state, head.order, options.now - reader.headSince);
    retireReader(state, reader, options.onFlush);
    return;
  }
  if (handOff(state, reader, options.now)) {
    options.onFlush();
  }
}

function checkReaderProgress(state: ReaderState, onFlush: () => void): void {
  state.check = undefined;
  if (state.isClosed) {
    return;
  }
  try {
    const now = state.deps.clock.monotonicMs();
    const lateMs = Math.max(0, now - state.checkDueAt);
    for (const reader of [...state.readers]) {
      reader.startedAt += lateMs;
      reader.headSince += lateMs;
      checkReader(state, reader, { now, onFlush });
    }
    if (
      state.queued.length > 0 ||
      state.readers.some((reader) => reader.sent.length > 0 || !reader.isReady)
    ) {
      armReaderCheck(state, onFlush);
    }
  } catch (error) {
    state.deps.logger.error("checking seat reader progress threw", { error });
  }
}

function armReaderCheck(state: ReaderState, onFlush: () => void): void {
  if (state.check === undefined) {
    state.checkDueAt = state.deps.clock.monotonicMs() + CHECK_MS;
    state.check = state.deps.clock.setTimer(CHECK_MS, () => checkReaderProgress(state, onFlush));
  }
}

export { armReaderCheck, clearTimer, closeReaders, recordStartupFailure, retireReader, sendBatch };
