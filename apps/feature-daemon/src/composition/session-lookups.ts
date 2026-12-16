import type { DeclarationRepository } from "#features/declarations/declaration.repository.ts";
import type { DeclarationRead } from "#features/declarations/declaration.types.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { SeatService, SeatSummary } from "#features/seats/seat.service.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/*
 * The session each running seat's process runs, as the names that follow it read it every watch period
 * (33-session-names.md section 4), looked up again only when something the daemon already holds about the seat says
 * the session may have changed. A full lookup reads the seat's processes and resolves its transcript, and an idle
 * fleet's sessions do not change, so reading them every period cost the host thousands of process reads a second.
 *
 * A seat's session changes only through what the daemon sees first: a new process (a restart, a resume, a model
 * switch), a new screen, the program drawing (a person working in it, a program starting late, an in-program resume
 * or clear), an operator's binding or declaration, a reload of the profile that says where its transcripts are, or
 * another seat starting, ending or having its session recorded, which can decide which seat a transcript in a shared
 * folder belongs to. A program writes the files that name its session as it draws: while the seat drew within the
 * settling time its session is looked up every period, then once when that time has passed, and once more a late
 * while after, so files written after the program last drew, with nothing drawn since, are found within that while
 * rather than never. The names a session's file holds are still read every period, from the file's size, so a rename
 * written to it from anywhere shows as promptly as before.
 */

/** How long after a seat last drew its program's session files are written: a lookup after this saw them. */
const SETTLE_MS = 2000;
/** When the one late lookup after a seat last drew is made, for files written since with nothing drawn. */
const LATE_MS = 60_000;

/** What the daemon already holds about a seat that any change to the session it runs shows in first. */
interface SeatMarks {
  /** The seat's harness profile, a new object after a reload. */
  readonly profile: HarnessProfile | undefined;
  readonly pid: number | undefined;
  /** When the seat's open episode began, which a new generation changes. */
  readonly run: number | undefined;
  /** The binding an operator chose for the seat with its file's identity, and when its declaration last changed. */
  readonly binding: string | undefined;
  readonly declared: number | string | undefined;
  /** When the seat's screen was opened, and when its program last drew; both undefined with no screen. */
  readonly openedAt: number | undefined;
  readonly lastOutputAt: number | undefined;
}

/** One seat's last lookup: what the seat and the fleet looked like, what was found and when. */
interface Looked<Found> {
  readonly marks: SeatMarks;
  readonly fleet: string;
  readonly found: Found;
  readonly lookedAt: number;
  /** The last period the seat was checked in, by a lookup or by its marks. */
  readonly checked: number;
}

interface SessionLookupsDeps<Found> {
  marksOf(seat: SeatName): SeatMarks;
  /** The full lookup of the seat's session. */
  look(seat: SeatName): Found;
  now(): number;
}

interface SessionLookups<Found> {
  /** The seat's session, looked up only when the seat changed since its last lookup or that one was not settled. */
  of(seat: SeatName): Found;
  /**
   * A new watch period over these running seats, a seat no longer among them forgotten. `fleet` names every seat's
   * process and declaration; when it changes, each seat is looked up again once.
   */
  beginPeriod(options: { readonly running: readonly SeatName[]; readonly fleet: string }): void;
}

/** Where a seat's marks are read from: the seat service, its screen, its binding, its declaration and its profile. */
interface MarkSources {
  readonly seats: Pick<SeatService, "summary">;
  activityOf(
    seat: SeatName,
  ): { readonly openedAt: number; readonly lastOutputAt: number | undefined } | undefined;
  bindingOf(seat: SeatName): string | undefined;
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  readonly declarations: Pick<DeclarationRepository, "get">;
}

/** When the seat's declaration last changed, or why it cannot be read. */
function declaredAt(sources: MarkSources, seat: SeatName): number | string | undefined {
  const read = sources.declarations.get(seat);
  if (read === undefined) {
    return undefined;
  }
  if (!read.ok) {
    return read.error.reason;
  }
  return read.value.updatedAt;
}

/** The seat's marks as the daemon holds them now: no process or file is read. */
function seatMarksOf(sources: MarkSources, seat: SeatName): SeatMarks {
  const summary = sources.seats.summary(seat);
  const activity = sources.activityOf(seat);
  return {
    profile: sources.harnessOf(seat),
    pid: summary?.pid,
    run: summary?.run,
    binding: sources.bindingOf(seat),
    declared: declaredAt(sources, seat),
    openedAt: activity?.openedAt,
    lastOutputAt: activity?.lastOutputAt,
  };
}

function isSameMarks(left: SeatMarks, right: SeatMarks): boolean {
  return (
    left.profile === right.profile &&
    left.pid === right.pid &&
    left.run === right.run &&
    left.binding === right.binding &&
    left.declared === right.declared &&
    left.openedAt === right.openedAt &&
    left.lastOutputAt === right.lastOutputAt
  );
}

/** How long after the seat last drew, or its screen opened, a moment is. A seat with no screen is always recent. */
type Stage = "recent" | "settled" | "late";

function stageAt(marks: SeatMarks, at: number): Stage {
  const drewAt = marks.lastOutputAt ?? marks.openedAt;
  if (drewAt === undefined || at - drewAt < SETTLE_MS) {
    return "recent";
  }
  if (at - drewAt < LATE_MS) {
    return "settled";
  }
  return "late";
}

/** Whether the last lookup still stands: made in the stage this moment is in, past the recent one. */
function isCurrent(last: Looked<unknown>, at: number): boolean {
  const stage = stageAt(last.marks, at);
  return stage !== "recent" && stageAt(last.marks, last.lookedAt) === stage;
}

/** Which seat a declaration is and when it last changed, or why it cannot be read. */
function changedAt(read: DeclarationRead): string {
  if (!read.ok) {
    return read.error.reason;
  }
  return `${read.value.seat}:${read.value.updatedAt}`;
}

/**
 * Every seat's process and declaration as the daemon holds them: another seat starting, ending or having its session
 * recorded changes it.
 */
function fleetMarkOf(
  rows: readonly Pick<SeatSummary, "seat" | "pid" | "run" | "hasExited">[],
  declarations: readonly DeclarationRead[],
): string {
  return [
    ...rows.map((row) => `${row.seat}:${row.pid}:${row.run}:${row.hasExited}`),
    ...declarations.map(changedAt),
  ].join(" ");
}

function createSessionLookups<Found>(deps: SessionLookupsDeps<Found>): SessionLookups<Found> {
  const looks = new Map<SeatName, Looked<Found>>();
  let period = 0;
  let fleet = "";
  return {
    of: (seat: SeatName): Found => {
      const last = looks.get(seat);
      // Within one period a seat is checked once: its marks are not read again, nor its session looked up.
      if (last?.checked === period) {
        return last.found;
      }
      const marks = deps.marksOf(seat);
      // Dated before it reads, so what it read is never taken for later than it is.
      const lookedAt = deps.now();
      if (
        last !== undefined &&
        last.fleet === fleet &&
        isSameMarks(last.marks, marks) &&
        isCurrent(last, lookedAt)
      ) {
        looks.set(seat, { ...last, checked: period });
        return last.found;
      }
      const found = deps.look(seat);
      looks.set(seat, { marks, fleet, found, lookedAt, checked: period });
      return found;
    },
    beginPeriod: (options: { readonly running: readonly SeatName[]; readonly fleet: string }): void => {
      period += 1;
      ({ fleet } = options);
      const kept = new Set(options.running);
      for (const seat of [...looks.keys()]) {
        if (!kept.has(seat)) {
          looks.delete(seat);
        }
      }
    },
  };
}

export type { SeatMarks, SessionLookups };
export { createSessionLookups, fleetMarkOf, seatMarksOf };
