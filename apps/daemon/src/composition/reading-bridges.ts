import type { NamedSeatsFailure } from "#kernel/named-seats.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";

/*
 * The bridge the reading verbs are built over, `seatUsage` and `activityHistory`, written once here so the daemon's
 * root and the server's test world both build them the same way: the seats a call names, taken from the seats
 * feature's list.
 */

/** The seats feature's list, and the seats a call names from it. */
interface NamedSeats<Row> {
  list(): readonly Row[];
  /** Every listed seat when none is named, else each named seat once, in the order first named. */
  named(names: readonly string[] | undefined): Result<readonly Row[], NamedSeatsFailure>;
}

/**
 * The seats a reading verb answers for, from the list. A name that is no seat name is refused as such, and one no
 * listed seat has as an unknown seat, so a caller hears which name it got wrong.
 */
function createNamedSeatsBridge<
  Row extends {
    readonly seat: SeatName;
    readonly name?: SeatName | undefined;
    readonly id?: string | undefined;
    readonly hostSession?: string | undefined;
  },
>(seats: { list(): readonly Row[]; seatOf?(name: SeatName): SeatName }): NamedSeats<Row> {
  return {
    list: (): readonly Row[] => seats.list(),
    named: (names: readonly string[] | undefined): Result<readonly Row[], NamedSeatsFailure> => {
      const listed = seats.list();
      if (names === undefined) {
        return ok(listed);
      }
      const chosen: Row[] = [];
      const seenSeats = new Set<SeatName>();
      for (const name of new Set(names)) {
        const seat = parseSeatName(name);
        if (!seat.ok) {
          return err({ kind: "invalidName", name });
        }
        const resolved = seats.seatOf?.(seat.value) ?? seat.value;
        // A seat renamed while it runs is named by either name (docs/architecture.md), its `seat_<n>` id, or Desktop's
        // id.
        const row = listed.find(
          (candidate) =>
            candidate.seat === resolved ||
            candidate.seat === seat.value ||
            candidate.name === seat.value ||
            candidate.id === seat.value ||
            candidate.hostSession === seat.value,
        );
        if (row === undefined) {
          return err({ kind: "unknownSeat", seat: name });
        }
        if (!seenSeats.has(row.seat)) {
          seenSeats.add(row.seat);
          chosen.push(row);
        }
      }
      return ok(chosen);
    },
  };
}

export type { NamedSeats };
export { createNamedSeatsBridge };
