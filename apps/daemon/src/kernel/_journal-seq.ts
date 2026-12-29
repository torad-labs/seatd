import type { JournalSeq } from "./journal.repository.ts";

function isJournalSeq(value: number): value is JournalSeq {
  return Number.isInteger(value) && value >= 0;
}

/** A position in the journal; 0 is the one before its first entry. */
export function journalSeqOf(value: number): JournalSeq {
  if (!isJournalSeq(value)) {
    throw new Error(`not a journal position: ${value}`);
  }
  return value;
}
