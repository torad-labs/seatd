type Read = IteratorResult<Uint8Array>;

interface NativeOutput {
  chunk(bytes: Uint8Array): Promise<Uint8Array>;
  finish(isComplete: boolean): Promise<void>;
}

/**
 * A generator queues return() behind next(). During a switch a silent descendant can
 * hold that read forever, so the relay must be able to cancel the capture directly.
 * Only a natural EOF flushes the decoder; a cut stream is not a complete last line.
 */
function nativeOutput(output: AsyncIterable<Uint8Array>, session: NativeOutput): AsyncIterable<Uint8Array> {
  const source = output[Symbol.asyncIterator]();
  let ending: Promise<Read> | undefined;

  async function finish(isComplete: boolean): Promise<Read> {
    if (isComplete) {
      await session.finish(true);
    } else {
      // Retirement must not wait for a pending read to release the source's return().
      await Promise.all([session.finish(false), source.return?.()]);
    }
    return { done: true, value: undefined };
  }

  function cancel(): Promise<Read> {
    ending ??= finish(false);
    return ending;
  }

  async function next(): Promise<Read> {
    if (ending !== undefined) {
      return ending;
    }
    try {
      const read = await source.next();
      if (ending !== undefined) {
        return ending;
      }
      if (read.done === true) {
        ending = finish(true);
        return ending;
      }
      const value = await session.chunk(read.value);
      return ending ?? { done: false, value };
    } catch (error) {
      await cancel();
      throw error;
    }
  }

  return { [Symbol.asyncIterator]: (): AsyncIterator<Uint8Array> => ({ next, return: cancel }) };
}

export { nativeOutput };
