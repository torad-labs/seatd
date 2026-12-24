import type { JournalRepository } from "#kernel/journal.repository.ts";
import { LONG_LOG_BYTES, LONGEST_LOG_BYTES, logBytes } from "./database-checkpoint-child.adapter.ts";

/** Longer than a page of the database, so each entry adds a few pages to its log. */
const ENTRY_CHARACTERS = 6000;
const LONG_ENTRY_CHARACTERS = 500_000;
/** Several times what the longest log here takes, so a log that something shortens ends the writing all the same. */
const MOST_ENTRIES = 1000;

/** One write of the daemon's to its journal. */
function writeEntry(journal: JournalRepository, characters = ENTRY_CHARACTERS): void {
  journal.append({
    kind: "attach_write",
    seat: undefined,
    episode: undefined,
    body: { text: "x".repeat(characters) },
  });
}

/** A write of the daemon's that takes its log a long way at once. */
function writeLongEntry(journal: JournalRepository): void {
  writeEntry(journal, LONG_ENTRY_CHARACTERS);
}

/** Writes to the journal until the log of the database at `path` is `lengths` times as long as one worth copying. */
function lengthenLog(path: string, journal: JournalRepository, lengths = 1): void {
  for (let entry = 0; entry < MOST_ENTRIES && logBytes(path) < LONG_LOG_BYTES * lengths; entry += 1) {
    writeLongEntry(journal);
  }
}

/** Writes on until a checkpoint that holds the log lets it go at its next copy, however slow the disk is. */
function lengthenToLongest(path: string, journal: JournalRepository): void {
  lengthenLog(path, journal, LONGEST_LOG_BYTES / LONG_LOG_BYTES);
}

export { lengthenLog, lengthenToLongest, writeEntry, writeLongEntry };
