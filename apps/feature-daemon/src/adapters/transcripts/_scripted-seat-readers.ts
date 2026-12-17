import type {
  ReaderAnswer,
  ReaderHandlers,
  ReaderProcess,
  ReaderRequest,
  SeatOrder,
} from "./seat-reader.types.ts";

/*
 * The seat reader processes of a test (seat-reader.adapter.test.ts): the edge the daemon's seat reader starts, scripted.
 * A scripted reader holds each order it is sent until the test answers it, with the time its read took by the
 * reader's own clock that the test says, so no machine's speed is in what the daemon's side is shown.
 */

/** One reader the daemon started, and what the test has it say. */
interface ScriptedReader {
  /** Every order the daemon sent it, in order, answered or not. */
  readonly received: readonly SeatOrder[];
  /** The orders it has not answered, oldest first: the first is the one it is on. */
  unanswered(): readonly SeatOrder[];
  /** Whether the daemon ended it. */
  isKilled(): boolean;
  /** Answers the oldest order it has not answered, as the real reader does: the read took `tookMs` by its clock. */
  answerOldest(tookMs: number): void;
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

function scriptedSeatReaders(): ScriptedSeatReaders {
  const started: ScriptedReader[] = [];
  let isFailingStarts = false;
  const start = (handlers: ReaderHandlers): ReaderProcess => {
    const received: SeatOrder[] = [];
    const unanswered: SeatOrder[] = [];
    let isKilled = false;
    let end: () => void = (): void => undefined;
    const exited = new Promise<void>((resolve) => {
      end = resolve;
    });
    started.push({
      received,
      unanswered: () => unanswered,
      isKilled: () => isKilled,
      answerOldest: (tookMs: number): void => {
        const order = unanswered.shift();
        if (order === undefined) {
          throw new Error("the scripted reader has no order to answer");
        }
        handlers.onAnswer(answerTo(order, tookMs));
      },
    });
    const send = (request: ReaderRequest): void => {
      if (request.kind === "read") {
        received.push(...request.orders);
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
