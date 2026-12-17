import type { TimerId } from "#kernel/clock.port.ts";
import type { ReaderAnswer, ReaderProcess, SeatOrder, SeatReaderDeps } from "./seat-reader.types.ts";
import type { Pause } from "./seat-reader-pause.policy.ts";

/* What the daemon keeps of its seat readers (seat-reader.adapter.ts): the readers running, and the orders they hold. */

/** One order for a reader, and every caller waiting on its answer (seat-reader-waiting.adapter.ts). */
interface Pending {
  readonly order: SeatOrder;
  /** The order as data, which an order asked while it waits is compared by. */
  readonly key: string;
  readonly waiters: ((answer: ReaderAnswer | undefined) => void)[];
  /**
   * The reader whose answer to it counts, or undefined while it waits in the queue. An order handed from a held
   * reader to another stays in the held one's list until that one answers it, which then counts for nothing.
   */
  owner: Reader | undefined;
  /** Gives the answer to every caller waiting on it. */
  settle(answer: ReaderAnswer | undefined): void;
}

/** One running reader, and the orders it was sent and has not answered yet, oldest first. */
interface Reader {
  readonly child: ReaderProcess;
  readonly sent: Pending[];
  isReady: boolean;
  startedAt: number;
  /** Since when the oldest sent order has been the one the reader is on. */
  headSince: number;
  /** Ends this reader once it has had nothing to do for a while, while another one runs. */
  idle: TimerId | undefined;
}

interface ReaderState {
  readonly deps: SeatReaderDeps;
  readonly readers: Reader[];
  readonly queued: Pending[];
  readonly pauses: Map<string, Pause>;
  flush: TimerId | undefined;
  /** When the armed flush is due (the clock's monotonic time): one asked for sooner moves it earlier. */
  flushDueAt: number;
  check: TimerId | undefined;
  /** When the armed check is due: a check that runs later than this ran on a loop that was late. */
  checkDueAt: number;
  /** Consecutive reader startups that failed before becoming ready, used for exponential backoff. */
  startupFailures: number;
  /** Earliest monotonic timestamp (the clock's) at which another reader may be spawned. */
  nextStartAt: number;
  isClosed: boolean;
}

export type { Pending, Reader, ReaderState };
