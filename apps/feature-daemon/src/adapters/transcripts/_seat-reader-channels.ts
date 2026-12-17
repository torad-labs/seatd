import type { ReaderAnswer, ReaderHandlers, ReaderProcess, ReaderRequest } from "./seat-reader.types.ts";
import type { ReaderChannel } from "./seat-reader-child.adapter.ts";

/*
 * The channels between the daemon and its seat readers in a test (seat-reader-timing.adapter.test.ts): each reader
 * the daemon starts is the real reader's own code, served over a channel in memory. A message sent is not received
 * in the same turn, as over the IPC channel Bun gives a child: it is delivered when the test lets the channels run.
 */

/** One reader's side of the channel, and every answer it sent, as the daemon was told them. */
interface ReaderEnd {
  readonly answers: readonly ReaderAnswer[];
}

interface MemoryReaders {
  /** Every reader started, in order. */
  readonly started: readonly ReaderEnd[];
  start(handlers: ReaderHandlers): ReaderProcess;
  /** Whether a message is on its way. */
  hasPending(): boolean;
  /** Delivers the messages on their way, and the ones their receivers send in answer, until none is left. */
  deliver(): void;
}

/** `serve` is what each reader runs: the real reader's own code, given its end of the channel. */
function memoryReaders(serve: (channel: ReaderChannel) => void): MemoryReaders {
  const started: { answers: ReaderAnswer[] }[] = [];
  const onTheWay: (() => void)[] = [];
  const start = (handlers: ReaderHandlers): ReaderProcess => {
    const answers: ReaderAnswer[] = [];
    started.push({ answers });
    let received: (request: ReaderRequest) => void = (): void => undefined;
    let closed: () => void = (): void => undefined;
    let end: () => void = (): void => undefined;
    const exited = new Promise<void>((resolve) => {
      end = resolve;
    });
    serve({
      onRequest: (handler: (request: ReaderRequest) => void): void => {
        received = handler;
      },
      onClose: (handler: () => void): void => {
        closed = handler;
      },
      send: (answer: ReaderAnswer): void => {
        answers.push(answer);
        onTheWay.push(() => handlers.onAnswer(answer));
      },
    });
    return {
      send: (request: ReaderRequest): void => {
        onTheWay.push(() => received(request));
      },
      // The daemon ends its side of the channel; the reader is told as a child is when its parent's end closes.
      kill: (): void => {
        onTheWay.push(() => closed());
        end();
      },
      exitCode: null,
      signalCode: null,
      exited,
    };
  };
  return {
    started,
    start,
    hasPending: (): boolean => onTheWay.length > 0,
    deliver: (): void => {
      for (let next = onTheWay.shift(); next !== undefined; next = onTheWay.shift()) {
        next();
      }
    },
  };
}

export { type MemoryReaders, memoryReaders, type ReaderEnd };
