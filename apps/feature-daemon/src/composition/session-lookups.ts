import type { DeclarationRepository } from "#features/declarations/declaration.repository.ts";
import type { DeclarationRead } from "#features/declarations/declaration.types.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { SeatService, SeatSummary } from "#features/seats/seat.service.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { isLookKept, type SeatMarks, type SeatMoment } from "./session-look.policy.ts";

/*
 * The session each running seat's process runs, as the names that follow it read it every watch period
 * (33-session-names.md section 4), looked up again only when something the daemon already holds about the seat says
 * the session may have changed, and at least once a minute (session-look.policy.ts). A full lookup reads the seat's
 * processes and resolves its transcript, and an idle fleet's sessions do not change, so reading them every period
 * cost the host thousands of process reads a second.
 *
 * A seat's session changes through what the daemon sees first: a new process (a restart, a resume, a model switch), a
 * new screen, the program drawing (a person working in it, a program starting late, an in-program resume or clear),
 * an operator's binding or the file at its path, a declaration, a reload of the profile that says where its
 * transcripts are, or a seat in the same folder starting, ending or having its session recorded, which can decide
 * which seat a transcript there belongs to. What none of those show is seen within a minute. The names a session's
 * file holds are still read every period, from the file's size.
 */

/** One seat's last lookup: the seat and its folder as they were, what was found, and the period it was last checked. */
interface Looked<Found> {
  readonly moment: SeatMoment;
  readonly found: Found;
  readonly checked: number;
}

interface SessionLookupsDeps<Found> {
  marksOf(seat: SeatName): SeatMarks;
  /** The full lookup of the seat's session. */
  look(seat: SeatName): Found;
  now(): number;
}

interface SessionLookups<Found> {
  /** The seat's session, looked up unless its last lookup is kept (session-look.policy.ts). */
  of(seat: SeatName): Found;
  /**
   * A new watch period over these running seats, a seat no longer among them forgotten. `folders` names, for each
   * seat, the processes and declarations of the seats in its folder; when that changes, the seat is looked up again.
   */
  beginPeriod(options: {
    readonly running: readonly SeatName[];
    readonly folders: ReadonlyMap<SeatName, string>;
  }): void;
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

/** The seat's marks as the daemon holds them now: no process is read. */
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

/**
 * For each seat, the processes and declarations of every seat whose folder is written as the same string as its own:
 * the folder the seat's program was launched in, as its row says. That is where a neighbour that could have written
 * its transcript usually works, but contention is judged by where each process works, through symlinks. A program
 * started in another folder than its seat's (`-C`, a folder it chose itself, a resume from elsewhere), and one folder
 * spelled two ways (a trailing slash, a symlink), fall outside this mark and are seen by the minute look instead. A
 * declaration that cannot be read could be anywhere, so it counts in every folder.
 */
function folderMarksOf(
  rows: readonly Pick<SeatSummary, "seat" | "pid" | "run" | "hasExited" | "workDir">[],
  declarations: readonly DeclarationRead[],
): ReadonlyMap<SeatName, string> {
  const byFolder = new Map<string, string[]>();
  const everywhere: string[] = [];
  const add = (folder: string, mark: string): void => {
    const marks = byFolder.get(folder) ?? [];
    marks.push(mark);
    byFolder.set(folder, marks);
  };
  const running = new Map(rows.map((row): [SeatName, string] => [row.seat, String(row.workDir)]));
  for (const row of rows) {
    add(String(row.workDir), `${row.seat}:${row.pid}:${row.run}:${row.hasExited}`);
  }
  for (const read of declarations) {
    if (read.ok) {
      // A running seat's declaration counts under its row's folder string, which its declared folder may spell
      // otherwise; a stopped seat's, under its declared folder.
      const folder = running.get(read.value.seat) ?? read.value.workDir;
      add(folder, `${read.value.seat}:${read.value.updatedAt}`);
    } else {
      everywhere.push(read.error.reason);
    }
  }
  // Each folder's mark is joined once and shared by its seats: a fleet in one folder would otherwise join every
  // seat's marks once for each of its seats, every period (#112).
  const joined = new Map<string, string>();
  const markOf = (folder: string): string => {
    let mark = joined.get(folder);
    if (mark === undefined) {
      mark = [...(byFolder.get(folder) ?? []), ...everywhere].join(" ");
      joined.set(folder, mark);
    }
    return mark;
  };
  return new Map(rows.map((row): [SeatName, string] => [row.seat, markOf(String(row.workDir))]));
}

function createSessionLookups<Found>(deps: SessionLookupsDeps<Found>): SessionLookups<Found> {
  const looks = new Map<SeatName, Looked<Found>>();
  let period = 0;
  let folders: ReadonlyMap<SeatName, string> = new Map();
  return {
    of: (seat: SeatName): Found => {
      const last = looks.get(seat);
      // Within one period a seat is checked once: its marks are not read again, nor its session looked up.
      if (last?.checked === period) {
        return last.found;
      }
      // Dated before it reads, so what it read is never taken for later than it is.
      const moment: SeatMoment = {
        marks: deps.marksOf(seat),
        folder: folders.get(seat) ?? "",
        at: deps.now(),
      };
      if (last !== undefined && isLookKept(last.moment, moment)) {
        looks.set(seat, { ...last, checked: period });
        return last.found;
      }
      const found = deps.look(seat);
      looks.set(seat, { moment, found, checked: period });
      return found;
    },
    beginPeriod: (options: {
      readonly running: readonly SeatName[];
      readonly folders: ReadonlyMap<SeatName, string>;
    }): void => {
      period += 1;
      ({ folders } = options);
      const kept = new Set(options.running);
      for (const seat of [...looks.keys()]) {
        if (!kept.has(seat)) {
          looks.delete(seat);
        }
      }
    },
  };
}

export type { SessionLookups };
export { createSessionLookups, folderMarksOf, seatMarksOf };
