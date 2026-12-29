/*
 * Uniform lifecycle coordinator for background daemon blocks (`messaging-pump`, `turn-inbox`, `history-retention`,
 * `drained-recovery`, and any future subsystem): arms blocks idempotently once the daemon reaches ready, awaits their
 * in-flight work in parallel during `quiesce`, and stops them in reverse registration order (LIFO) on disposal. Every
 * block is stopped even when one fails, and the failures are thrown together once all have run.
 */

interface DaemonLifecycleBlock {
  readonly name: string;
  arm?(): void;
  settled?(): Promise<void>;
  stop?(): Promise<void> | void;
}

interface DaemonLifecycle {
  armAll(): void;
  settledAll(): Promise<void>;
  stopAll(): Promise<void>;
}

/** Stops one block, answering what its stop threw rather than throwing it, so the blocks before it still stop. */
async function stopOne(block: DaemonLifecycleBlock): Promise<Error | undefined> {
  try {
    await block.stop?.();
    return undefined;
  } catch (error) {
    return new Error(`the ${block.name} block did not stop`, { cause: error });
  }
}

/** Stops the blocks from `index` down to the first, one after another, and answers every failure among them. */
async function stopReverse(
  blocks: readonly DaemonLifecycleBlock[],
  index: number,
): Promise<readonly Error[]> {
  const block = blocks[index];
  if (block === undefined) {
    return [];
  }
  const failure = await stopOne(block);
  const earlier = await stopReverse(blocks, index - 1);
  if (failure === undefined) {
    return earlier;
  }
  return [failure, ...earlier];
}

function createDaemonLifecycle(blocks: readonly DaemonLifecycleBlock[]): DaemonLifecycle {
  let hasArmed = false;
  let hasStopped = false;
  return {
    armAll(): void {
      if (hasArmed || hasStopped) {
        return;
      }
      hasArmed = true;
      for (const block of blocks) {
        block.arm?.();
      }
    },
    settledAll: async (): Promise<void> => {
      await Promise.all(blocks.map((block) => block.settled?.()));
    },
    stopAll: async (): Promise<void> => {
      if (hasStopped) {
        return;
      }
      hasStopped = true;
      const failures = await stopReverse(blocks, blocks.length - 1);
      if (failures.length > 0) {
        throw new AggregateError(failures, `${failures.length} daemon block(s) did not stop cleanly`);
      }
    },
  };
}

export type { DaemonLifecycle, DaemonLifecycleBlock };
export { createDaemonLifecycle };
