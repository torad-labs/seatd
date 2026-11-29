import type { ActivityState } from "#kernel/activity-record.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/*
 * Each seat's record of the activity `status` reports: every change of state with its time, kept in memory only, so
 * a restart starts each record again. It is fed the readings status, list and the sweep make, and a reading is a
 * change only when its state differs from the last one kept. A seat keeps at most `maxEntries` changes, the oldest
 * dropped first.
 */

/** A change of a seat's activity: the state it entered, and when, in epoch milliseconds. */
interface ActivityChange {
  readonly state: ActivityState;
  readonly at: number;
}

/** A seat's record over a window: when the record began, the change in force at the window's start, and its changes. */
interface SeatActivityRecord {
  readonly since: number;
  readonly held: ActivityChange | undefined;
  readonly changes: readonly ActivityChange[];
}

interface ActivityRecorderDeps {
  /** The most changes a seat's record keeps; the oldest goes first. */
  readonly maxEntries: number;
}

interface ActivityRecorder {
  /** A reading of the seat's state, made at its `at`. One older than the seat's last reading came late and is dropped. */
  noted(seat: SeatName, reading: ActivityChange): void;
  /** When the seat was last read, or undefined when it has no record. */
  lastReadAt(seat: SeatName): number | undefined;
  /** Drops the record of every seat not among `seats`. */
  keepOnly(seats: ReadonlySet<SeatName>): void;
  /** The seat's changes from `from` on, every one kept when `from` is undefined, or undefined when it has no record. */
  recordOf(seat: SeatName, from: number | undefined): SeatActivityRecord | undefined;
}

/** What the recorder keeps of a seat. */
interface KeptRecord {
  readonly since: number;
  readonly changes: ActivityChange[];
  lastReadAt: number;
}

function windowOf(kept: KeptRecord, from: number | undefined): SeatActivityRecord {
  if (from === undefined) {
    return { since: kept.since, held: undefined, changes: [...kept.changes] };
  }
  let start = kept.changes.findIndex((change) => change.at >= from);
  if (start === -1) {
    start = kept.changes.length;
  }
  return { since: kept.since, held: kept.changes[start - 1], changes: kept.changes.slice(start) };
}

function createActivityRecorder(deps: ActivityRecorderDeps): ActivityRecorder {
  const records = new Map<SeatName, KeptRecord>();
  return {
    noted: (seat: SeatName, reading: ActivityChange): void => {
      const { state, at } = reading;
      const kept = records.get(seat);
      if (kept === undefined) {
        records.set(seat, { since: at, changes: [{ state, at }], lastReadAt: at });
        return;
      }
      if (at < kept.lastReadAt) {
        return;
      }
      kept.lastReadAt = at;
      if (kept.changes.at(-1)?.state === state) {
        return;
      }
      kept.changes.push({ state, at });
      if (kept.changes.length > deps.maxEntries) {
        kept.changes.splice(0, kept.changes.length - deps.maxEntries);
      }
    },
    lastReadAt: (seat: SeatName): number | undefined => records.get(seat)?.lastReadAt,
    keepOnly: (seats: ReadonlySet<SeatName>): void => {
      for (const seat of records.keys()) {
        if (!seats.has(seat)) {
          records.delete(seat);
        }
      }
    },
    recordOf: (seat: SeatName, from: number | undefined): SeatActivityRecord | undefined => {
      const kept = records.get(seat);
      if (kept === undefined) {
        return undefined;
      }
      return windowOf(kept, from);
    },
  };
}

export type { ActivityChange, ActivityRecorder, ActivityRecorderDeps, SeatActivityRecord };
export { createActivityRecorder };
