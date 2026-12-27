import type { Clock } from "#kernel/clock.port.ts";
import type {
  ReaderAnswer,
  ReaderHandlers,
  ReaderProcess,
  ReaderRequest,
  SeatOrder,
  SeatTable,
} from "./seat-reader.types.ts";

/*
 * The seat reader processes of a test (seat-reader.adapter.test.ts): the edge the daemon's seat reader starts, scripted.
 * A scripted reader holds each order it is sent until the test answers it. The time its read took, which the real
 * reader measures by its own clock, is the time the test's clock has moved since the order became the one the reader
 * is on, so no scene can say a duration its own clock disproves.
 */

/** One reader the daemon started, and what the test has it say. */
interface ScriptedReader {
  /** Every order the daemon sent it, in order, answered or not. */
  readonly received: readonly SeatOrder[];
  /** The seat table of each batch it was sent, undefined for a batch without one. */
  readonly tables: readonly (SeatTable | undefined)[];
  /** The orders it has not answered, oldest first: the first is the one it is on. */
  unanswered(): readonly SeatOrder[];
  /** Whether the daemon ended it. */
  isKilled(): boolean;
  /** Answers the oldest order it has not answered, its read having taken as long as the order has been the one it is on. */
  answerOldest(): void;
  /** Ends the reader on its own, as a crash does, with whatever orders it holds. */
  exit(): void;
}

interface ScriptedSeatReaders {
  /** Every reader the daemon started, in order. */
  readonly started: readonly ScriptedReader[];
  start(handlers: ReaderHandlers): ReaderProcess;
  /** From now on a reader that is started ends before it is ready, as one that cannot start does. */
  failStarts(): void;
}

function answerTo(order: SeatOrder, tookMs: number): ReaderAnswer {
  if (order.kind === "processes") {
    return { kind: "processes", observation: { kind: "unknown", sampledAt: 0, reason: "scripted" }, tookMs };
  }
  return {
    kind: "transcript",
    evidence: { turn: undefined, program: undefined, assistant: undefined },
    tookMs,
  };
}

/** `clock` is the reader's own: the one the test moves, which the daemon's lateness does not reach. */
function scriptedSeatReaders(clock: Clock): ScriptedSeatReaders {
  const started: ScriptedReader[] = [];
  let isFailingStarts = false;
  const start = (handlers: ReaderHandlers): ReaderProcess => {
    const received: SeatOrder[] = [];
    const tables: (SeatTable | undefined)[] = [];
    const unanswered: SeatOrder[] = [];
    let onSince = 0;
    let isKilled = false;
    let end: () => void = (): void => undefined;
    const exited = new Promise<void>((resolve) => {
      end = resolve;
    });
    started.push({
      received,
      tables,
      unanswered: () => unanswered,
      isKilled: () => isKilled,
      answerOldest: (): void => {
        const order = unanswered.shift();
        if (order === undefined) {
          throw new Error("the scripted reader has no order to answer");
        }
        const now = clock.monotonicMs();
        const tookMs = now - onSince;
        onSince = now;
        handlers.onAnswer(answerTo(order, tookMs));
      },
      exit: (): void => {
        handlers.onExit();
      },
    });
    const send = (request: ReaderRequest): void => {
      if (request.kind === "read") {
        if (unanswered.length === 0) {
          onSince = clock.monotonicMs();
        }
        received.push(...request.orders);
        tables.push(request.table);
        unanswered.push(...request.orders);
      } else if (isFailingStarts) {
        handlers.onExit();
      } else {
        handlers.onAnswer({ kind: "ready" });
      }
    };
    const kill = (): void => {
      isKilled = true;
      end();
    };
    return { send, kill, exitCode: null, signalCode: null, exited };
  };
  return {
    started,
    start,
    failStarts: (): void => {
      isFailingStarts = true;
    },
  };
}

export { type ScriptedReader, type ScriptedSeatReaders, scriptedSeatReaders };
