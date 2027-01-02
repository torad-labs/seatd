import type { AgyNews } from "../../acp/agy-connection.types.ts";

/** What `agy` says, kept until the session reads it. */
class NewsQueue {
  readonly unread: AgyNews[] = [];
  waiting: PromiseWithResolvers<IteratorResult<AgyNews>> | undefined;
  readonly #flushes: (() => void)[] = [];
  #hasReturnedDone: boolean;
  hasReader: boolean;
  isOver: boolean;

  constructor() {
    this.#hasReturnedDone = false;
    this.hasReader = false;
    this.isOver = false;
  }

  #resolveFlushes(): void {
    for (const resolve of this.#flushes.splice(0)) {
      resolve();
    }
  }

  push(news: AgyNews): void {
    if (this.#hasReturnedDone) {
      return;
    }
    const { waiting } = this;
    this.waiting = undefined;
    if (waiting === undefined) {
      this.unread.push(news);
    } else {
      waiting.resolve({ value: news, done: false });
    }
  }

  end(): void {
    this.isOver = true;
    if (this.waiting !== undefined) {
      this.waiting.resolve({ value: undefined, done: true });
      this.waiting = undefined;
      this.#hasReturnedDone = true;
      this.#resolveFlushes();
    } else if (!this.hasReader) {
      this.#resolveFlushes();
    }
  }

  /** Resolves once an attached reader has handled every queued item and waits for the next, or immediately if unread. */
  flushed(): Promise<void> {
    const isIdle = this.unread.length === 0 && this.waiting !== undefined;
    if (!this.hasReader || this.#hasReturnedDone || isIdle) {
      return Promise.resolve();
    }
    const flush = Promise.withResolvers<void>();
    this.#flushes.push(flush.resolve);
    return flush.promise;
  }

  next(): Promise<IteratorResult<AgyNews>> {
    this.hasReader = true;
    const news = this.unread.shift();
    if (news !== undefined) {
      return Promise.resolve({ value: news, done: false });
    }
    if (this.isOver) {
      this.#hasReturnedDone = true;
      this.#resolveFlushes();
      return Promise.resolve({ value: undefined, done: true });
    }
    this.waiting = Promise.withResolvers<IteratorResult<AgyNews>>();
    this.#resolveFlushes();
    return this.waiting.promise;
  }

  [Symbol.asyncIterator](): AsyncIterator<AgyNews> {
    this.hasReader = true;
    return this;
  }
}

export { NewsQueue };
