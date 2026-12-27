import type {
  ResolvedSeat,
  ResolveRefusalReason,
  ResolveSessionArguments,
  ResolveSessionResult,
} from "@seatd/protocol/verb-resolve-session";
import type { ResolvableSeat, SeatSessionRead, SessionResolveSeats } from "./session-resolve.port.ts";

/*
 * A session reference turned into the live seat that runs it (35-durable-turn-inbox.md section 8). Each field given
 * is looked up by what it is, and they must not disagree. `seat` and `desktopId` are lookups in the seat table;
 * `sessionId` alone inspects every live seat, a cost the lead accepted for a call a surface makes once. A reference
 * no live seat answers is refused by name, never guessed: a raw tmux pane, a program started outside seatd and a seat
 * that ended all read `session-not-held`, and nothing is ever typed for them.
 */

/** Resolves session references against the daemon's own seats. */
interface SessionResolver {
  resolve(ref: ResolveSessionArguments): ResolveSessionResult;
}

function refused(reason: ResolveRefusalReason): ResolveSessionResult {
  return { kind: "refused", reason, detail: undefined, seat: undefined };
}

/** The seat as the reply names it. */
function seatOf(seat: ResolvableSeat): ResolvedSeat {
  return { seat: seat.seat, name: seat.name, run: seat.run, io: seat.io };
}

/** The seat's socket, or `no-inbox` naming the seat and why it has none. */
function answerOf(seat: ResolvableSeat, sessionId: string | undefined): ResolveSessionResult {
  if (seat.inbox === undefined) {
    return { kind: "refused", reason: "no-inbox", detail: seat.noInbox, seat: seatOf(seat) };
  }
  return { kind: "resolved", ...seatOf(seat), inbox: seat.inbox, desktopId: seat.desktopId, sessionId };
}

/** The seat a name reaches, as `seatKeyOf` reads it: its `seat_<n>` id, its called name, its launched name, or Desktop's. */
function seatNamed(
  seats: SessionResolveSeats,
  live: readonly ResolvableSeat[],
  name: string,
): ResolvableSeat | undefined {
  const byId = live.find((seat) => seat.id === name);
  const byLabel = live.find((seat) => seat.name === name) ?? live.find((seat) => seat.seat === name);
  if (byId !== undefined && byLabel !== undefined && byId.seat !== byLabel.seat) {
    return undefined;
  }
  const direct = byId ?? byLabel ?? seatStartedBy(live, name);
  if (direct !== undefined) {
    return direct;
  }
  const key = seats.seatKeyOf?.(name);
  if (key === undefined) {
    return undefined;
  }
  return live.find((seat) => seat.seat === key);
}

/** The running pipe seat the Desktop session started, the newer when two run. */
function seatStartedBy(live: readonly ResolvableSeat[], desktopId: string): ResolvableSeat | undefined {
  let started: ResolvableSeat | undefined;
  for (const seat of live) {
    if (seat.desktopId === desktopId && (started === undefined || seat.run > started.run)) {
      started = seat;
    }
  }
  return started;
}

function knownSessionOf(read: SeatSessionRead): string | undefined {
  if (read.kind === "known") {
    return read.sessionId;
  }
  return undefined;
}

/**
 * A seat found by its name or its Desktop session. With a `sessionId`, a seat positively known to write another
 * conversation is refused `ref-mismatch` (after a `/clear` the words meant for the old one do not go to it); one whose
 * conversation cannot be told is taken.
 */
function answerForFound(
  seats: SessionResolveSeats,
  found: ResolvableSeat,
  sessionId: string | undefined,
): ResolveSessionResult {
  const known = knownSessionOf(seats.sessionOf(found.seat));
  if (sessionId !== undefined && known !== undefined && known !== sessionId) {
    return refused("ref-mismatch");
  }
  return answerOf(found, known);
}

/** The one live seat whose program writes the session, by each seat's evidence. */
function answerForSession(
  seats: SessionResolveSeats,
  live: readonly ResolvableSeat[],
  sessionId: string,
): ResolveSessionResult {
  const writing: ResolvableSeat[] = [];
  let couldBeWriting = 0;
  for (const seat of live) {
    const read = seats.sessionOf(seat.seat);
    if (read.kind === "known" && read.sessionId === sessionId) {
      writing.push(seat);
    } else if (read.kind === "ambiguous" && read.candidates.includes(sessionId)) {
      couldBeWriting += 1;
    }
  }
  const [only] = writing;
  if (only !== undefined && writing.length === 1 && couldBeWriting === 0) {
    return answerOf(only, sessionId);
  }
  if (writing.length + couldBeWriting === 0) {
    return refused("session-not-held");
  }
  return refused("session-ambiguous");
}

function resolveOver(seats: SessionResolveSeats, ref: ResolveSessionArguments): ResolveSessionResult {
  const live = seats.live();
  let named: ResolvableSeat | undefined;
  let started: ResolvableSeat | undefined;
  if (ref.seat !== undefined) {
    named = seatNamed(seats, live, ref.seat);
    if (named === undefined) {
      return refused("no-such-seat");
    }
  }
  if (ref.desktopId !== undefined) {
    started = seatStartedBy(live, ref.desktopId);
    if (started === undefined) {
      return refused("no-such-desktop-session");
    }
  }
  if (named !== undefined && started !== undefined && named.seat !== started.seat) {
    return refused("ref-mismatch");
  }
  const found = named ?? started;
  if (found !== undefined) {
    return answerForFound(seats, found, ref.sessionId);
  }
  if (ref.sessionId === undefined) {
    return refused("no-such-seat");
  }
  return answerForSession(seats, live, ref.sessionId);
}

/** The resolver over the daemon's seats. */
function createSessionResolver(seats: SessionResolveSeats): SessionResolver {
  return {
    resolve: (ref: ResolveSessionArguments): ResolveSessionResult => resolveOver(seats, ref),
  };
}

export type { SessionResolver };
export { createSessionResolver };
