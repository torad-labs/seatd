import type { FeedOutcome } from "#features/screen/screen.types.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import type { ScreenEngine, ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";

/** The engine, whose feed throws once the parser is said to reject chunks. */
function rejectingFeedOf(engine: ScreenEngine, isBroken: () => boolean): ScreenEngine {
  return {
    ...engine,
    feed: (bytes: Uint8Array): FeedOutcome => {
      if (isBroken()) {
        throw new Error("parser rejected the chunk");
      }
      return engine.feed(bytes);
    },
    [Symbol.dispose]: (): void => engine[Symbol.dispose](),
  };
}

/** The native screen library, as the memory engine stands for it, with the faults the FFI can give. */
export interface FaultyEngines extends ScreenEngineFactory {
  /** The next screen the library is asked to create throws, as an FFI that returned a null handle. */
  failNextCreate(message: string): void;
  /** From now on every feed throws, as a parser that rejected the chunk. */
  breakFeeds(): void;
  /** The next single feed throws, allowing a reset screen engine to recover cleanly. */
  breakNextFeed(): void;
}

export function createFaultyEngines(): FaultyEngines {
  const inner = createMemoryScreenEngineFactory();
  let createFailure: string | undefined;
  let isFeedBroken = false;
  let brokenFeedCount = 0;
  return {
    create: (size: GridSize): ScreenEngine => {
      if (createFailure !== undefined) {
        const message = createFailure;
        createFailure = undefined;
        throw new Error(message);
      }
      return rejectingFeedOf(inner.create(size), () => {
        if (isFeedBroken) {
          return true;
        }
        if (brokenFeedCount > 0) {
          brokenFeedCount -= 1;
          return true;
        }
        return false;
      });
    },
    failNextCreate: (message: string): void => {
      createFailure = message;
    },
    breakFeeds: (): void => {
      isFeedBroken = true;
    },
    breakNextFeed: (): void => {
      brokenFeedCount += 1;
    },
  };
}
