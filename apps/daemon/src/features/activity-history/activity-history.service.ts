import type { Clock } from "#kernel/clock.port.ts";
import type { NamedSeatsFailure } from "#kernel/named-seats.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ActivityRecorder, SeatActivityRecord } from "./activity-recorder.service.ts";

/*
 * `activityHistory` (docs/agent-integration.md): each seat's record of the activity status reports, read from the
 * recorder, and the sweep that keeps it within seconds of every change. The record is fed by the readings status
 * and list already make; the sweep reads only the seats none of those reached lately, as status reads them, so it
 * starts no process and reads nothing status does not.
 */

const MS_PER_MINUTE = 60_000;
/** A seat read within this share of the sweep's interval is not read again by the sweep. */
const FRESH_SHARE = 0.5;

/** A seat as the history reads it from the daemon's list. */
interface HistorySeat {
  readonly seat: SeatName;
}

/** The daemon's seats: every one it lists, and the ones a call names. */
interface HistorySeats {
  list(): readonly HistorySeat[];
  /** Every listed seat when none is named, else each named seat once, in the order first named. */
  named(names: readonly string[] | undefined): Result<readonly HistorySeat[], NamedSeatsFailure>;
}

interface ActivityHistoryDeps {
  readonly recorder: ActivityRecorder;
  readonly seats: HistorySeats;
  /** Reads the seat's activity as status does, which notes the reading in the recorder. */
  readonly readings: { read(seat: SeatName): Promise<unknown> };
  readonly clock: Pick<Clock, "now">;
  /** How often the sweep runs. */
  readonly sweepIntervalMs: number;
}

interface SeatActivityHistory extends SeatActivityRecord {
  readonly seat: SeatName;
}

/** The seats asked for, every listed seat when none is named, and how many minutes back. */
interface HistoryRequest {
  readonly names: readonly string[] | undefined;
  readonly sinceMinutes: number | undefined;
}

interface ActivityHistoryService {
  /** Each seat's record, in the order named; a seat no reading reached yet is read first. */
  historiesOf(request: HistoryRequest): Promise<Result<readonly SeatActivityHistory[], NamedSeatsFailure>>;
  /** Reads each listed seat no reading reached lately, and forgets the seats the daemon no longer lists. */
  sweep(): Promise<void>;
}

function createActivityHistoryService(deps: ActivityHistoryDeps): ActivityHistoryService {
  const { recorder, readings, clock } = deps;
  const freshMs = deps.sweepIntervalMs * FRESH_SHARE;
  return {
    historiesOf: async (
      request: HistoryRequest,
    ): Promise<Result<readonly SeatActivityHistory[], NamedSeatsFailure>> => {
      const chosen = deps.seats.named(request.names);
      if (!chosen.ok) {
        return chosen;
      }
      const unread = chosen.value.filter((row) => recorder.lastReadAt(row.seat) === undefined);
      await Promise.all(unread.map((row) => readings.read(row.seat)));
      const now = clock.now();
      let from: number | undefined;
      if (request.sinceMinutes !== undefined) {
        from = now - request.sinceMinutes * MS_PER_MINUTE;
      }
      // A seat status could not read has no record: it is answered as one that begins now, with no change yet.
      const empty: SeatActivityRecord = { since: now, held: undefined, changes: [] };
      return ok(
        chosen.value.map((row) => ({ seat: row.seat, ...(recorder.recordOf(row.seat, from) ?? empty) })),
      );
    },
    sweep: async (): Promise<void> => {
      const listed = deps.seats.list();
      recorder.keepOnly(new Set(listed.map((row) => row.seat)));
      const staleBefore = clock.now() - freshMs;
      const stale = listed.filter(
        (row) => (recorder.lastReadAt(row.seat) ?? Number.NEGATIVE_INFINITY) <= staleBefore,
      );
      await Promise.all(stale.map((row) => readings.read(row.seat)));
    },
  };
}

export type { ActivityHistoryDeps, ActivityHistoryService, HistoryRequest, HistorySeat, SeatActivityHistory };
export { createActivityHistoryService };
