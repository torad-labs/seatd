import type { ManualClock } from "@seatd/host/manual-clock.memory";
import type { MemoryCheckpoints } from "#features/seats/seat-storage.memory.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import type {
  JournalEntry,
  JournalRepository,
  JournalSeq,
  StoredJournalEntry,
} from "#kernel/journal.repository.ts";

/** The journal on disk, with a switch that refuses appends like storage that went away. */
export interface MemoryJournal extends JournalRepository, MemoryCheckpoints {
  all(): readonly StoredJournalEntry[];
  /** While set, every append throws and stores nothing, as a journal whose disk went away. */
  isRefusingAppends: boolean;
}

export function createMemoryJournal(clock: ManualClock): MemoryJournal {
  const inner = createJournalRepositoryMemory({ now: () => clock.now() });
  const journal: MemoryJournal = {
    append(entry: JournalEntry): JournalSeq {
      if (journal.isRefusingAppends) {
        throw new Error("memory: the journal refuses appends");
      }
      return inner.append(entry);
    },
    since: (seq: JournalSeq, limit: number) => inner.since(seq, limit),
    prune: inner.prune,
    all: () => inner.all(),
    checkpoint: () => inner.checkpoint(),
    isRefusingAppends: false,
  };
  return journal;
}
