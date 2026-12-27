import type {
  JournalEntry,
  JournalRepository,
  JournalSeq,
  StoredJournalEntry,
} from "./journal.repository.ts";

interface JournalRepositoryMemory extends JournalRepository {
  readonly entries: readonly StoredJournalEntry[];
  all(): readonly StoredJournalEntry[];
  /** Notes the journal as it stands; the returned function drops every line appended since. */
  checkpoint(): () => void;
}

interface JournalRepositoryMemoryOptions {
  now(): number;
}

/** A sequence is a whole number from 1, as the database's rowid is. */
function isJournalSeq(value: number): value is JournalSeq {
  return Number.isInteger(value) && value >= 1;
}

export function createJournalRepositoryMemory(
  options: JournalRepositoryMemoryOptions,
): JournalRepositoryMemory {
  const entries: StoredJournalEntry[] = [];

  return {
    append(entry: JournalEntry): JournalSeq {
      const seq = (entries.at(-1)?.seq ?? 0) + 1;
      if (!isJournalSeq(seq)) {
        throw new Error(`${seq} is not a journal sequence`);
      }
      entries.push({ ...entry, seq, at: options.now() });
      return seq;
    },
    since: (seq: JournalSeq, limit: number): readonly StoredJournalEntry[] =>
      entries.filter((stored) => stored.seq > seq).slice(0, limit),
    prune: (overBy: number, limit: number): number => {
      const pruned = new Set(
        entries
          .slice(0, -1)
          .filter((stored) => stored.at <= overBy)
          .slice(0, limit),
      );
      entries.splice(0, entries.length, ...entries.filter((stored) => !pruned.has(stored)));
      return pruned.size;
    },
    get entries(): readonly StoredJournalEntry[] {
      return entries;
    },
    all(): readonly StoredJournalEntry[] {
      return entries;
    },
    checkpoint: (): (() => void) => {
      const { length } = entries;
      return (): void => {
        entries.length = length;
      };
    },
  };
}
