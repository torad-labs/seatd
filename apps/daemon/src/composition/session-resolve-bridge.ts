import type { SessionIdentity } from "#features/sessions/session-identity.port.ts";
import type {
  ResolvableSeat,
  SeatSessionRead,
  SessionResolveSeats,
} from "#features/sessions/session-resolve.port.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { ServerSeats } from "#server/feature-ports.port.ts";

/*
 * The seats `resolveSession` reads (35-durable-turn-inbox.md section 8), filled from the seat service, the inbox's
 * socket paths and the session evidence: seatd's own seat table, and nothing of the machine's processes or panes.
 */

/** What the resolver's seats are read from. */
interface SessionResolveSeatsDeps {
  readonly seats: Pick<ServerSeats, "list" | "isAlive" | "isShellSeat"> &
    Partial<Pick<ServerSeats, "seatOf">>;
  /** Absent, no seat's conversation can be told. */
  readonly sessions: Pick<SessionIdentity, "inspectSession"> | undefined;
  /** Absent, no seat has a socket. */
  inboxOf?(name: SeatName): string | undefined;
}

function noInboxOf(
  deps: SessionResolveSeatsDeps,
  seat: SeatName,
  isPipe: boolean,
): ResolvableSeat["noInbox"] {
  if (isPipe) {
    return "no-pipe-inbox";
  }
  if (deps.seats.isShellSeat(seat)) {
    return "shell-seat";
  }
  return "no-input-box";
}

function ioOf(isPipe: boolean): ResolvableSeat["io"] {
  if (isPipe) {
    return "pipe";
  }
  return "pty";
}

function liveSeats(deps: SessionResolveSeatsDeps): readonly ResolvableSeat[] {
  const live: ResolvableSeat[] = [];
  for (const row of deps.seats.list()) {
    const { run } = row;
    if (run !== undefined && !row.hasExited && deps.seats.isAlive(row.seat)) {
      live.push({
        seat: row.seat,
        name: row.name,
        run,
        io: ioOf(row.isPipe),
        desktopId: row.hostSession,
        inbox: deps.inboxOf?.(row.seat),
        noInbox: noInboxOf(deps, row.seat, row.isPipe),
        id: row.id,
      });
    }
  }
  return live;
}

function sessionOf(deps: SessionResolveSeatsDeps, seat: SeatName): SeatSessionRead {
  const inspection = deps.sessions?.inspectSession(seat);
  if (inspection === undefined) {
    return { kind: "unknown" };
  }
  if ((inspection.state === "bound" || inspection.state === "known") && inspection.sessionId !== null) {
    return { kind: "known", sessionId: inspection.sessionId };
  }
  if (inspection.state === "ambiguous") {
    return { kind: "ambiguous", candidates: inspection.candidates.map((candidate) => candidate.sessionId) };
  }
  return { kind: "unknown" };
}

function sessionResolveSeatsOf(deps: SessionResolveSeatsDeps): SessionResolveSeats {
  return {
    live: (): readonly ResolvableSeat[] => liveSeats(deps),
    sessionOf: (seat: SeatName): SeatSessionRead => sessionOf(deps, seat),
    seatKeyOf: (name: string): SeatName | undefined => {
      const parsed = parseSeatName(name);
      if (!parsed.ok) {
        return undefined;
      }
      return deps.seats.seatOf?.(parsed.value);
    },
  };
}

export type { SessionResolveSeatsDeps };
export { sessionResolveSeatsOf };
