import type { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import type { JournalRepository } from "#kernel/journal.repository.ts";
import { lengthenLog, writeEntry, writeLongEntry } from "./_long-log.ts";
import { ownDatabasePath, removeOwnDatabase } from "./_own-database-file.ts";
import {
  createDatabaseCheckpoint,
  type DatabaseCheckpoint,
  LONG_LOG_BYTES,
  logBytes,
} from "./database-checkpoint-child.adapter.ts";
import { createJournalRepositorySqlite } from "./journal.sqlite.ts";
import { mintJournalSeq } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/*
 * What keeps a slow disk off the daemon's main loop: a write syncs the log only when it starts it again from the top,
 * which the length of the log's file shows. The files and SQLite are real; how long a copy takes is the test's.
 */

// Some of these write logs of up to 64 MiB, which takes long on a busy machine.
const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const QUICK_COPY_MS = 1;
const SLOW_COPY_MS = 5000;
/** Far longer than a log gets on any disk, in lengths of one worth copying. */
const VERY_LONG = 40;
const MORE_THAN_THREE = 5;
const BEFORE_THE_FIRST_ENTRY = mintJournalSeq(0);
const MORE_THAN_WRITTEN = 10_000;

interface Disk {
  copyMs: number;
}

/** The time as a checkpoint reads it, before a copy and after it, by when `during` has happened. */
function clockOf(disk: Disk, during: () => void = (): void => undefined): () => number {
  let now = 0;
  let isCopying = false;
  return (): number => {
    if (isCopying) {
      during();
    }
    isCopying = !isCopying;
    now += disk.copyMs;
    return now;
  };
}

interface DaemonDatabase {
  readonly path: string;
  readonly database: Database;
  readonly journal: JournalRepository;
  /** A checkpoint of it, whose copies take as long as this clock says. */
  checkpointBy(monotonicMs: () => number): DatabaseCheckpoint;
}

function withDaemonDatabase(run: (daemon: DaemonDatabase) => void): void {
  const path = ownDatabasePath("checkpoint");
  const checkpoints: DatabaseCheckpoint[] = [];
  try {
    using seatd = openSeatdDatabase({ path });
    run({
      path,
      database: seatd.database,
      journal: createJournalRepositorySqlite({ database: seatd.database, now: () => 0 }),
      checkpointBy: (monotonicMs: () => number): DatabaseCheckpoint => {
        const checkpoint = createDatabaseCheckpoint(path, monotonicMs);
        checkpoints.push(checkpoint);
        return checkpoint;
      },
    });
  } finally {
    for (const checkpoint of checkpoints) {
      checkpoint.close();
    }
    removeOwnDatabase(path);
  }
}

/** What one more write of the daemon's adds to the log. Less than nothing when it starts the log again. */
function bytesAddedBy({ path, journal }: DaemonDatabase): number {
  const before = logBytes(path);
  writeEntry(journal);
  return logBytes(path) - before;
}

test("the daemon's own writes only add to a long log, and copy none of it into the database", () => {
  withDaemonDatabase(({ path, journal }) => {
    const before = Bun.file(path).size;
    lengthenLog(path, journal, 2);
    expect(Bun.file(path).size).toBe(before);
  });
});

test("the daemon's writes only add to the log until three copies in a row were quick, and then start it again", () => {
  withDaemonDatabase((daemon) => {
    const { path, journal, checkpointBy } = daemon;
    lengthenLog(path, journal);
    const disk = { copyMs: SLOW_COPY_MS };
    const checkpoint = checkpointBy(clockOf(disk));
    const written = journal.since(BEFORE_THE_FIRST_ENTRY, MORE_THAN_WRITTEN).length;
    const copies = [SLOW_COPY_MS, QUICK_COPY_MS, QUICK_COPY_MS, SLOW_COPY_MS, QUICK_COPY_MS, QUICK_COPY_MS];
    for (const copyMs of copies) {
      disk.copyMs = copyMs;
      expect(checkpoint.copy().kind).toBe("held");
      expect(bytesAddedBy(daemon)).toBeGreaterThan(0);
    }

    expect(checkpoint.copy().kind).toBe("letGo");
    expect(bytesAddedBy(daemon)).toBeLessThan(0);
    expect(logBytes(path)).toBeLessThan(LONG_LOG_BYTES);
    expect(journal.since(BEFORE_THE_FIRST_ENTRY, MORE_THAN_WRITTEN)).toHaveLength(
      written + copies.length + 1,
    );
  });
});

test("while the daemon has committed nothing new, however often it is asked, the log is not let go", () => {
  withDaemonDatabase((daemon) => {
    const { path, database, journal, checkpointBy } = daemon;
    lengthenLog(path, journal);
    const checkpoint = checkpointBy(clockOf({ copyMs: QUICK_COPY_MS }));
    expect(checkpoint.copy().kind).toBe("held");
    const copied = logBytes(path);

    // A write the disk holds up part way: ever more of its pages are in the log, and it is not committed.
    database.run("PRAGMA cache_size = 1");
    database.run("BEGIN");
    for (let asked = 1; asked <= MORE_THAN_THREE; asked += 1) {
      lengthenLog(path, journal, 1 + asked);
      expect(logBytes(path)).toBeGreaterThan(copied);
      expect(checkpoint.copy().kind).toBe("held");
    }
    database.run("COMMIT");
    expect(bytesAddedBy(daemon)).toBeGreaterThan(0);
  });
});

test("a log the daemon added to during the copy is not let go, however quick the copies are", () => {
  withDaemonDatabase((daemon) => {
    const { path, journal, checkpointBy } = daemon;
    lengthenLog(path, journal);
    const clock = clockOf({ copyMs: QUICK_COPY_MS }, () => writeEntry(journal));
    const checkpoint = checkpointBy(clock);
    for (let asked = 0; asked < MORE_THAN_THREE; asked += 1) {
      expect(checkpoint.copy().kind).toBe("held");
      expect(bytesAddedBy(daemon)).toBeGreaterThan(0);
    }
  });
});

test("others who write to a slow disk get most of its time: the pause after a copy is far longer than the copy", () => {
  withDaemonDatabase(({ path, journal, checkpointBy }) => {
    lengthenLog(path, journal);
    const checkpoint = checkpointBy(clockOf({ copyMs: SLOW_COPY_MS }));
    const copied = checkpoint.copy();
    expect(copied.kind === "held" && copied.pauseMs).toBeGreaterThan(SLOW_COPY_MS * 2);
  });
});

test("a disk that is never quick lets the log start again once it is very long, though the daemon writes all the time", () => {
  withDaemonDatabase((daemon) => {
    const { path, journal, checkpointBy } = daemon;
    const clock = clockOf({ copyMs: SLOW_COPY_MS }, () => writeEntry(journal));
    const checkpoint = checkpointBy(clock);
    let lengths = 1;
    lengthenLog(path, journal);
    while (lengths < VERY_LONG && checkpoint.copy().kind === "held") {
      lengths += 1;
      lengthenLog(path, journal, lengths);
    }
    expect(lengths).toBeLessThan(VERY_LONG);
    // The first of these copies what came during the last copy, and the second starts the log again.
    writeEntry(journal);
    writeEntry(journal);
    expect(logBytes(path)).toBeLessThan(LONG_LOG_BYTES);
  });
});

test("a log that no process copies is copied by the daemon's own write once it is very long, and starts again", () => {
  withDaemonDatabase(({ path, journal }) => {
    let longest = 0;
    while (longest < LONG_LOG_BYTES * VERY_LONG && logBytes(path) >= longest) {
      longest = logBytes(path);
      writeLongEntry(journal);
    }
    expect(longest).toBeLessThan(LONG_LOG_BYTES * VERY_LONG);
    expect(logBytes(path)).toBeLessThan(LONG_LOG_BYTES);
  });
});
