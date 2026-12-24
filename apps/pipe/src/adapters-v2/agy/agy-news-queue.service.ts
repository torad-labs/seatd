import type { AgyNews } from "../../acp/agy-connection.types.ts";

/** What `agy` says, kept until the session reads it. */
class NewsQueue {
  readonly unread: AgyNews[] = [];
  waiting: PromiseWithResolvers<IteratorResult<AgyNews>> | undefined;
  isOver: boolean;

  constructor() {
    this.isOver = false;
  }

  push(news: AgyNews): void {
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
    this.waiting?.resolve({ value: undefined, done: true });
    this.waiting = undefined;
  }

  next(): Promise<IteratorResult<AgyNews>> {
    const value = this.unread.shift();
    if (value !== undefined) {
      return Promise.resolve({ value, done: false });
    }
    if (this.isOver) {
      return Promise.resolve({ value: undefined, done: true });
    }
    this.waiting = Promise.withResolvers<IteratorResult<AgyNews>>();
    return this.waiting.promise;
  }

  [Symbol.asyncIterator](): AsyncIterator<AgyNews> {
    return this;
  }
}

export { NewsQueue };
