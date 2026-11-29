import type { SeatName } from "#kernel/seat-name.ts";
import type { ResolvableSeat, SeatSessionRead, SessionResolveSeats } from "./session-resolve.port.ts";

/** The seats resolution reads, kept in memory, with what changes a live seat's facts in the daemon. */
interface MemoryResolveSeats extends SessionResolveSeats {
  /** A seat starts, its conversation unknown until one is set. */
  start(seat: ResolvableSeat): void;
  /** The seat is called `to` from now on; its launched name stays its key. */
  rename(seat: SeatName, to: SeatName): void;
  /** What the seat's evidence now says it writes: a `/clear`, a resume, or a read that cannot tell. */
  writes(seat: SeatName, read: SeatSessionRead): void;
  /** The seat's process ends. */
  end(seat: SeatName): void;
}

const UNKNOWN: SeatSessionRead = { kind: "unknown" };

function createMemoryResolveSeats(): MemoryResolveSeats {
  const seats = new Map<SeatName, ResolvableSeat>();
  const sessions = new Map<SeatName, SeatSessionRead>();
  return {
    live: (): readonly ResolvableSeat[] => [...seats.values()],
    sessionOf: (seat: SeatName): SeatSessionRead => sessions.get(seat) ?? UNKNOWN,
    start(seat: ResolvableSeat): void {
      seats.set(seat.seat, seat);
      sessions.delete(seat.seat);
    },
    rename(seat: SeatName, to: SeatName): void {
      const found = seats.get(seat);
      if (found !== undefined) {
        seats.set(seat, { ...found, name: to });
      }
    },
    writes(seat: SeatName, read: SeatSessionRead): void {
      sessions.set(seat, read);
    },
    end(seat: SeatName): void {
      seats.delete(seat);
      sessions.delete(seat);
    },
  };
}

export type { MemoryResolveSeats };
export { createMemoryResolveSeats };
