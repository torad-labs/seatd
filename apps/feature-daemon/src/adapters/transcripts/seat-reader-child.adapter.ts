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

function send(answer: ReaderAnswer): void {
  process.send?.(answer);
}

/** The answer to one order, timed by this process's own clock, which the daemon's lateness does not reach. */
function answerOf(work: SeatReadingWork, order: SeatOrder): ReaderAnswer {
  const started = performance.now();
  try {
    if (order.kind === "processes") {
      const observation = work.processes(order.owner, order.isFresh);
      return { kind: "processes", observation, tookMs: performance.now() - started };
    }
    const evidence = work.transcript(order.seat, order.ask);
    return { kind: "transcript", evidence, tookMs: performance.now() - started };
  } catch (error) {
    return { kind: "failed", reason: messageOf(error), tookMs: performance.now() - started };
  }
}

/**
 * Serves the daemon that started this process until its channel closes, which it does when the daemon ends. Its
 * processes are read through `observerOf`, which main.ts builds for the containment mode the daemon names at start.
 */
function runSeatReader(
  observerOf: (containment: SeatReaderContainment | undefined) => ProcessObserver,
): void {
  let work: SeatReadingWork | undefined;
  process.on("message", (message: ReaderRequest): void => {
    if (message.kind === "start") {
      work = createSeatReadingWork({
        homeDir: message.homeDir,
        observer: observerOf(message.containment),
        recordRunningSession: (
          seat: SeatName,
          sessionId: string,
          started: { readonly pid: number; readonly startedAtMs: number },
        ): void =>
          send({
            kind: "runningSession",
            seat,
            sessionId,
            process: { pid: started.pid, startedAtMs: started.startedAtMs },
          }),
      });
      send({ kind: "ready" });
      return;
    }
    if (message.table !== undefined) {
      work?.takeTable(message.table);
    }
    for (const order of message.orders) {
      if (work === undefined) {
        send({ kind: "failed", reason: "the seat reader was not started", tookMs: 0 });
      } else {
        send(answerOf(work, order));
      }
    }
  });
  process.on("disconnect", (): void => {
    process.exit(0);
  });
}

export { runSeatReader, SEAT_READER_FLAG };
