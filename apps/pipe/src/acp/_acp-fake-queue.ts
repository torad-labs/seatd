function createAsyncQueue<T>(): {
  readonly iterable: AsyncIterable<T>;
  push(value: T): void;
  end(): void;
  /** Whether all that was pushed has been taken, and its reader has come back for more. */
  isRead(): boolean;
} {
  const queue: T[] = [];
  let waiter: PromiseWithResolvers<IteratorResult<T>> | undefined;
  let isClosed = false;
  return {
    push: (value: T): void => {
      if (waiter !== undefined) {
        const target = waiter;
        waiter = undefined;
        target.resolve({ value, done: false });
        return;
      }
      queue.push(value);
    },
    end: (): void => {
      isClosed = true;
      if (waiter !== undefined) {
        const target = waiter;
        waiter = undefined;
        target.resolve({ value: undefined, done: true });
      }
    },
    isRead: (): boolean => queue.length === 0 && waiter !== undefined,
    iterable: {
      [Symbol.asyncIterator]: (): AsyncIterator<T> => ({
        next: (): Promise<IteratorResult<T>> => {
          const buffered = queue.shift();
          if (buffered !== undefined) {
            return Promise.resolve({ value: buffered, done: false });
          }
          if (isClosed) {
            return Promise.resolve({ value: undefined, done: true });
          }
          const nextWaiter = Promise.withResolvers<IteratorResult<T>>();
          waiter = nextWaiter;
          return nextWaiter.promise;
        },
      }),
    },
  };
}

export { createAsyncQueue };
