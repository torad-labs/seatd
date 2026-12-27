import type { SeatStorage } from "./seat-storage.port.ts";

/**
 * A memory store the memory transaction can undo. `checkpoint` notes the store as it stands and
 * returns the function that puts it back there.
 */
export interface MemoryCheckpoints {
  checkpoint(): () => void;
}

/**
 * The memory repositories' transaction. Before `run` it takes a checkpoint of every store it covers,
 * and when `run` throws it puts each back, newest first, and rethrows, so the writes of a failed run
 * are undone as the SQLite transaction undoes them. A nested call takes its own checkpoints, so an
 * inner throw undoes only the inner writes, as a savepoint does for an error that is not the disk's
 * (seat-storage.port.ts says when SQLite ends the enclosing transaction instead). A store it does not
 * cover keeps what a failed run wrote.
 */
export function createSeatStorageMemory(options?: {
  readonly covers: readonly MemoryCheckpoints[];
}): SeatStorage {
  const covers = options?.covers ?? [];
  const open = { depth: 0 };
  return {
    transaction: <Outcome>(run: () => Outcome): Outcome => {
      const restores = covers.map((store) => store.checkpoint());
      open.depth += 1;
      try {
        return run();
      } catch (runError) {
        for (const restore of restores.toReversed()) {
          restore();
        }
        throw runError;
      } finally {
        open.depth -= 1;
      }
    },
    isInTransaction: (): boolean => open.depth > 0,
  };
}
