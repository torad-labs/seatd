import { expect, test } from "bun:test";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import { lengthenLog, writeEntry } from "./_long-log.ts";
import { ownDatabasePath, removeOwnDatabase } from "./_own-database-file.ts";
import { createDatabaseCheckpoint, LONG_LOG_BYTES, logBytes } from "./database-checkpoint-child.adapter.ts";
import { createJournalRepositorySqlite } from "./journal.sqlite.ts";
import { mintJournalSeq } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/*
 * What keeps a slow disk off the daemon's main loop: a write syncs the log only when it starts it again from the top,
 * which the length of the log's file shows. The files and SQLite are real; how long a copy takes is the test's.
 */

const QUICK_COPY_MS = 1;
const SLOW_COPY_MS = 5000;
/** Too slow for a log just long enough to copy, and quick enough for one twice as long. */
const MIDDLING_COPY_MS = 150;
const BEFORE_THE_FIRST_ENTRY = mintJournalSeq(0);
const MORE_THAN_WRITTEN = 10_000;

function entriesIn(journal: JournalRepository): number {
  return journal.since(BEFORE_THE_FIRST_ENTRY, MORE_THAN_WRITTEN).length;
}

interface Disk {
  copyMs: number;
}

/** The time as a checkpoint reads it, before a copy and after it. */
function clockOf(disk: Disk): () => number {
  let now = 0;
  return (): number => {
    now += disk.copyMs;
    return now;
  };
}

function withDaemonDatabase(run: (path: string, journal: JournalRepository) => void): void {
  const path = ownDatabasePath("checkpoint");
  try {
    using seatd = openSeatdDatabase({ path });
    run(path, createJournalRepositorySqlite({ database: seatd.database, now: () => 0 }));
  } finally {
    removeOwnDatabase(path);
  }
}

test("the daemon's own writes only add to the log, however long it gets, and copy none of it into the database", () => {
  withDaemonDatabase((path, journal) => {
    const before = Bun.file(path).size;
    lengthenLog(path, journal, 2);
    expect(Bun.file(path).size).toBe(before);
  });
});

test("while copies are slow the daemon's writes only add to the log, and after a quick one they start it again", () => {
  withDaemonDatabase((path, journal) => {
    lengthenLog(path, journal);
    const written = entriesIn(journal);
    const disk = { copyMs: SLOW_COPY_MS };
    const checkpoint = createDatabaseCheckpoint(path, clockOf(disk));

    expect(checkpoint.copy()).toBe(false);
    // Asked again with nothing written since, as it is when the daemon is quiet for a while.
    expect(checkpoint.copy()).toBe(false);
    const copied = logBytes(path);
    writeEntry(journal);
    expect(logBytes(path)).toBeGreaterThan(copied);

    disk.copyMs = QUICK_COPY_MS;
    expect(checkpoint.copy()).toBe(true);
    writeEntry(journal);
    expect(logBytes(path)).toBeLessThan(LONG_LOG_BYTES);
    expect(entriesIn(journal)).toBe(written + 2);
  });
});

test("a disk that is never quick lets the log start again once it has grown longer, so it does not grow without end", () => {
  withDaemonDatabase((path, journal) => {
    const checkpoint = createDatabaseCheckpoint(path, clockOf({ copyMs: MIDDLING_COPY_MS }));
    lengthenLog(path, journal);
    expect(checkpoint.copy()).toBe(false);
    lengthenLog(path, journal, 2);
    expect(checkpoint.copy()).toBe(true);
  });
});
