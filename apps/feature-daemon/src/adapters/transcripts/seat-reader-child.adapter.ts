import type { SeatName } from "#kernel/seat-name.ts";
import type { ProcessObserver } from "./process-observation.types.ts";
import type { ReaderAnswer, ReaderRequest, SeatOrder, SeatReaderContainment } from "./seat-reader.types.ts";
import { createSeatReadingWork, type SeatReadingWork } from "./seat-reading.adapter.ts";

/*
 * The seat reader's side of its channel to the daemon (10-hot-path-and-performance.md, Reading the seats). The
 * daemon starts its own executable with SEAT_READER_FLAG, and main.ts runs this instead of a daemon: it answers each
 * order as it finishes it, so a read that never returns holds back only the orders after it, and the daemon, which
 * watches how long the oldest one takes, ends this process and starts another.
 */

/** The flag the daemon's own executable is started with to run as its seat reader. */
const SEAT_READER_FLAG = "--seat-reader";

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** The reader's end of its channel to the daemon: the IPC channel Bun gives a child, or a test's in its place. */
interface ReaderChannel {
  onRequest(handler: (request: ReaderRequest) => void): void;
  /** Told once the daemon's end of the channel has closed. */
  onClose(handler: () => void): void;
  send(answer: ReaderAnswer): void;
}

/** What the reader runs on: how its processes are observed, the clock its reads are timed by, and its channel. */
interface SeatReaderServing {
  observerOf(containment: SeatReaderContainment | undefined): ProcessObserver;
  /** The reader's own monotonic clock, in ms, which the daemon's lateness does not reach. */
  monotonicMs(): number;
  readonly channel: ReaderChannel;
  /** What the reader does when the daemon's end closes. */
  onClosed(): void;
}

/** The answer to one order, timed by the reader's own clock, which the daemon's lateness does not reach. */
function answerOf(work: SeatReadingWork, order: SeatOrder, monotonicMs: () => number): ReaderAnswer {
  const started = monotonicMs();
  try {
    if (order.kind === "processes") {
      const observation = work.processes(order.owner, order.isFresh);
      return { kind: "processes", observation, tookMs: monotonicMs() - started };
    }
    const evidence = work.transcript(order.seat, order.ask);
    return { kind: "transcript", evidence, tookMs: monotonicMs() - started };
  } catch (error) {
    return { kind: "failed", reason: messageOf(error), tookMs: monotonicMs() - started };
  }
}

/**
 * Serves the daemon that started this process until its channel closes, which it does when the daemon ends. Its
 * processes are read through `observerOf`, which main.ts builds for the containment mode the daemon names at start.
 */
function serveSeatReader(serving: SeatReaderServing): void {
  const { channel, monotonicMs } = serving;
  let work: SeatReadingWork | undefined;
  channel.onRequest((message: ReaderRequest): void => {
    if (message.kind === "start") {
      work = createSeatReadingWork({
        homeDir: message.homeDir,
        observer: serving.observerOf(message.containment),
        recordRunningSession: (
          seat: SeatName,
          sessionId: string,
          started: { readonly pid: number; readonly startedAtMs: number },
        ): void =>
          channel.send({
            kind: "runningSession",
            seat,
            sessionId,
            process: { pid: started.pid, startedAtMs: started.startedAtMs },
          }),
      });
      channel.send({ kind: "ready" });
      return;
    }
    if (message.table !== undefined) {
      work?.takeTable(message.table);
    }
    for (const order of message.orders) {
      if (work === undefined) {
        channel.send({ kind: "failed", reason: "the seat reader was not started", tookMs: 0 });
      } else {
        channel.send(answerOf(work, order, monotonicMs));
      }
    }
  });
  channel.onClose(serving.onClosed);
}

/** The reader as the daemon runs it: on the real clock, over the IPC channel its parent gave it. */
function runSeatReader(
  observerOf: (containment: SeatReaderContainment | undefined) => ProcessObserver,
): void {
  serveSeatReader({
    observerOf,
    monotonicMs: (): number => performance.now(),
    channel: {
      onRequest: (handler: (request: ReaderRequest) => void): void => {
        process.on("message", handler);
      },
      onClose: (handler: () => void): void => {
        process.on("disconnect", handler);
      },
      send: (answer: ReaderAnswer): void => {
        process.send?.(answer);
      },
    },
    onClosed: (): void => {
      process.exit(0);
    },
  });
}

export { type ReaderChannel, runSeatReader, SEAT_READER_FLAG, serveSeatReader };
