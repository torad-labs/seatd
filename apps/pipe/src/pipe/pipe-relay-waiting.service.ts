import type { Insertion } from "./pipe-relay.types.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";

/*
 * The lines `pipe-relay.service.ts` holds for the program apart from its caller's stream (32-pipe-seats.md): seatd's,
 * put in at line boundaries in the order they came, and the caller's lines that must wait for something first, such
 * as those behind a clear not yet run, which go back in line, in the order they came, once it is over. The relay's
 * steps run one at a time, each in its turn.
 */

interface Waiting {
  readonly bytes: Uint8Array;
  readonly isCurrent: (() => boolean) | undefined;
  readonly isControl?: true | undefined;
  settle(insertion: Insertion): void;
}

interface WaitingQueue {
  readonly waiting: Waiting[];
  /** Lines held until something they wait for is over, then put back in line. */
  readonly deferred: Set<Waiting>;
  turn: Promise<void>;
  readonly onError: ((line: string) => void) | undefined;
}

async function inTurn(queue: WaitingQueue, step: () => Promise<void>): Promise<void> {
  const previous = queue.turn;
  const next = Promise.withResolvers<void>();
  queue.turn = next.promise;
  await previous;
  try {
    await step();
  } finally {
    next.resolve();
  }
}

/** Puts `next` in line after what is waiting, and has `putWaiting` take the line in its turn. */
function enqueue(queue: WaitingQueue, next: Waiting, putWaiting: () => Promise<void>): void {
  queue.waiting.push(next);
  void inTurn(queue, putWaiting).catch((error: unknown) => {
    queue.onError?.(`seatd-pipe: relay insert failed: ${describeError(error)}`);
  });
}

/** Holds `next` until `wait` is over, then puts it in line; a line said unwritten meanwhile is not put back. */
function deferUntil(
  queue: WaitingQueue,
  held: { readonly next: Waiting; readonly wait: Promise<unknown> },
  putWaiting: () => Promise<void>,
): void {
  const { next, wait } = held;
  queue.deferred.add(next);
  const putBack = (): void => {
    if (queue.deferred.delete(next)) {
      enqueue(queue, next, putWaiting);
    }
  };
  wait.then(putBack, (error: unknown) => {
    queue.onError?.(`seatd-pipe: a held line's wait failed, so it goes on now: ${describeError(error)}`);
    putBack();
  });
}

/** Says every line still held unwritten, as when the program's input closed first. */
function settleUnwritten(queue: WaitingQueue): void {
  for (const waiting of [...queue.waiting.splice(0), ...queue.deferred]) {
    waiting.settle("unwritten");
  }
  queue.deferred.clear();
}

export type { Waiting, WaitingQueue };
export { deferUntil, enqueue, inTurn, settleUnwritten };
