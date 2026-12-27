import type { Admitter, Insertion, RelayOptions, RelaySink } from "./pipe-relay.types.ts";
import { describeError, joined, lineTextOf } from "./pipe-relay-framing.policy.ts";

/*
 * The lines `pipe-relay.service.ts` holds for the program apart from its caller's stream (docs/architecture.md): seatd's,
 * put in at line boundaries in the order they came, and the caller's lines that must wait for something first, such
 * as those behind a clear not yet run, which go back in line, in the order they came, once it is over, unless a line
 * after them answered them first (a Stop for messages held while a model switch waits for its answer). The relay's
 * steps run one at a time, each in its turn.
 */

interface Waiting {
  readonly bytes: Uint8Array;
  readonly isCurrent: (() => boolean) | undefined;
  readonly isControl?: true | undefined;
  readonly isManaged?: boolean | undefined;
  readonly admit?: Admitter | undefined;
  /** Held back by `deferUntil`, so a Stop can still reach it after release while it sits in `waiting` (#173). */
  readonly isHeld?: true | undefined;
  settle(insertion: Insertion): void;
}

interface WaitingQueue {
  sink: RelaySink;
  isClosed: boolean;
  isAtBoundary: boolean;
  isTerminal: boolean;
  preparing?: Uint8Array | undefined;
  readonly options: RelayOptions | undefined;
  readonly waiting: Waiting[];
  /** Lines held until something they wait for is over, then put back in line. */
  readonly deferred: Set<Waiting>;
  readonly firstLineWaiters: Set<(hasFirstLine: boolean) => void>;
  turn: Promise<void>;
  readonly onError: ((line: string) => void) | undefined;
}

/** Whether `bytes` reached the program's input; `failed` when a failed write was taken over and the relay stays open. */
type SendOutcome = "written" | "failed";

async function send(queue: WaitingQueue, bytes: Uint8Array): Promise<SendOutcome> {
  if (bytes.length === 0) {
    return "written";
  }
  try {
    await queue.sink.write(bytes);
    return "written";
  } catch (error) {
    if (queue.options?.onWriteFailed?.(error) === true) {
      return "failed";
    }
    close(queue);
    throw error;
  }
}

/** Replays return the old receipt without marking a new user line or touching the new child's input. */
async function writeWaiting(
  queue: WaitingQueue,
  next: Waiting,
  user: string | undefined,
): Promise<Insertion> {
  async function write(): Promise<"written" | "uncertain"> {
    let { bytes } = next;
    if (user !== undefined) {
      const marker = queue.options?.onUserLine?.(user);
      if (marker !== undefined) {
        bytes = joined([marker, bytes]);
      }
    }
    if ((await send(queue, bytes)) === "failed") {
      return "uncertain";
    }
    return "written";
  }
  return await (next.admit?.(write) ?? write());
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
  line: Uint8Array,
  wait: Promise<unknown>,
  putWaiting: () => Promise<void>,
): void {
  const next: Waiting = {
    bytes: line,
    isCurrent: undefined,
    isControl: true,
    isHeld: true,
    settle: (result: Insertion): void => {
      if (result === "unwritten") {
        queue.options?.onHeldUnwritten?.(lineTextOf(line), queue.isTerminal);
      }
    },
  };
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

/**
 * Takes out of the hold, in the order they came, each held line `answers` says it answered — including lines released
 * from an earlier wait and still in `waiting` before they are decided again (#173); none is written.
 */
function withdrawHeld(queue: WaitingQueue, answers: (line: string) => boolean): void {
  let index = 0;
  while (index < queue.waiting.length) {
    const held = queue.waiting[index];
    if (held !== undefined && held.isHeld === true && answers(lineTextOf(held.bytes))) {
      queue.waiting.splice(index, 1);
    } else {
      index += 1;
    }
  }
  for (const held of [...queue.deferred]) {
    if (answers(lineTextOf(held.bytes))) {
      queue.deferred.delete(held);
    }
  }
}

/** Resolves true once the caller's first whole line reaches the program, or false if closed or aborted first. */
function awaitFirstLine(
  queue: WaitingQueue & { readonly hasFirstLine: boolean },
  signal?: AbortSignal,
): Promise<boolean> {
  if (queue.hasFirstLine) {
    return Promise.resolve(true);
  }
  if (queue.isClosed || signal?.aborted === true) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      queue.firstLineWaiters.delete(onDone);
      resolve(false);
    };
    const onDone = (hasFirstLine: boolean): void => {
      signal?.removeEventListener("abort", onAbort);
      resolve(hasFirstLine);
    };
    queue.firstLineWaiters.add(onDone);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Wakes waiters once the caller's first whole line has reached the program. */
function noteFirstLine(queue: WaitingQueue): void {
  if (queue.firstLineWaiters.size === 0) {
    return;
  }
  for (const resolve of [...queue.firstLineWaiters]) {
    resolve(true);
  }
  queue.firstLineWaiters.clear();
}

/** Says every line still held unwritten, as when the program's input closed first. */
function close(queue: WaitingQueue): void {
  if (queue.isClosed) {
    return;
  }
  queue.isClosed = true;
  queue.isAtBoundary = false;
  for (const resolve of [...queue.firstLineWaiters]) {
    resolve(false);
  }
  queue.firstLineWaiters.clear();
  if (queue.preparing !== undefined) {
    queue.options?.onHeldUnwritten?.(lineTextOf(queue.preparing), queue.isTerminal);
    queue.preparing = undefined;
  }
  for (const waiting of [...queue.waiting.splice(0), ...queue.deferred]) {
    waiting.settle("unwritten");
  }
  queue.deferred.clear();
}

function takeReady(queue: WaitingQueue, hasFirstLine: boolean): Waiting | undefined {
  if (!queue.isAtBoundary) {
    return undefined;
  }
  if (hasFirstLine) {
    return queue.waiting.shift();
  }
  const index = queue.waiting.findIndex((line) => line.isManaged === true);
  if (index < 0) {
    return undefined;
  }
  return queue.waiting.splice(index, 1)[0];
}

function hasPendingInput(queue: WaitingQueue): boolean {
  return (
    !queue.isAtBoundary ||
    queue.waiting.length > 0 ||
    queue.deferred.size > 0 ||
    queue.preparing !== undefined
  );
}

export type { SendOutcome, Waiting, WaitingQueue };
export {
  awaitFirstLine,
  close,
  deferUntil,
  enqueue,
  hasPendingInput,
  inTurn,
  noteFirstLine,
  send,
  takeReady,
  withdrawHeld,
  writeWaiting,
};
