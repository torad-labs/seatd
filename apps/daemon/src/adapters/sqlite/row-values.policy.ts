import type { DaemonRunId } from "#features/daemon/daemon-run.repository.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { JournalSeq } from "#kernel/journal.repository.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";

// Reads back the branded values a SQLite row carries. A row this repository wrote holds only values it
// was handed as these types, so a read that finds anything else is a row it did not write, and fails
// loudly rather than hand the value on under a type it does not have.

/** A row id SQLite assigned: a whole number from 1. */
function isRowId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isDaemonRunId(value: unknown): value is DaemonRunId {
  return isRowId(value);
}

function isEpisodeId(value: unknown): value is EpisodeId {
  return isRowId(value);
}

/** A journal sequence is a rowid too. Reading since 0 starts before the first record, so 0 is one. */
function isJournalSeq(value: unknown): value is JournalSeq {
  return value === 0 || isRowId(value);
}

/** The id of a run, as the `daemon_runs` rowid carries it. */
export function mintDaemonRunId(value: unknown): DaemonRunId {
  if (!isDaemonRunId(value)) {
    throw new Error(`${String(value)} is not a daemon run id`);
  }
  return value;
}

/** The id of an episode, as the `episodes` rowid carries it. */
export function mintEpisodeId(value: unknown): EpisodeId {
  if (!isEpisodeId(value)) {
    throw new Error(`${String(value)} is not an episode id`);
  }
  return value;
}

/** A position in the journal, as the `journal` rowid carries it. */
export function mintJournalSeq(value: unknown): JournalSeq {
  if (!isJournalSeq(value)) {
    throw new Error(`${String(value)} is not a journal sequence`);
  }
  return value;
}

/** A seat's name, as a `seat` or `recipient` column carries it. */
export function readSeatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`${raw} is not a seat name`);
  }
  return parsed.value;
}

/** A seat's scope unit, as the `scope` column carries it. */
export function readScopeName(raw: string): ScopeName {
  const parsed = parseScopeName(raw);
  if (!parsed.ok) {
    throw new Error(`${raw} is not a seat scope unit`);
  }
  return parsed.value;
}
