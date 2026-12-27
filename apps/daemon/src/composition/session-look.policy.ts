/*
 * When the name watch may keep a seat's last session lookup rather than make it again (docs/architecture.md section 4).
 * It keeps it only while nothing the daemon holds about the seat or its folder changed, the lookup was made a settling
 * time after the seat last drew, and it is less than a minute old. Each of the three bounds a different miss:
 *
 * - a change the daemon sees (a process, a screen, a binding, a declaration, a profile, a neighbour) is acted on at the
 *   next period;
 * - files a program writes as it draws are seen, since a lookup made sooner after a draw is made again;
 * - anything the marks do not show (files written with nothing drawn, a neighbour's session found without a
 *   declaration, a lookup that could not tell, an exited process the log forgot) is seen within a minute and a period.
 *
 * A seat with no screen is looked up every period. A clock stepped back makes the next lookup again, and a draw the
 * clock now puts in the future counts as settled, so the minute still bounds it.
 */

/** How long after a seat last drew its program's session files are written: a lookup after this saw them. */
const SETTLE_MS = 2000;
/** How long a kept lookup is kept at most: past this the seat is looked up again, whatever its marks say. */
const LATE_MS = 60_000;

/** What the daemon already holds about a seat that any change to the session it runs shows in first. */
interface SeatMarks {
  /** The seat's harness profile, a new object after a reload: only which object it is counts. */
  readonly profile: object | undefined;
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

/** A seat's marks, the marks of the seats and declarations in its folder, at a moment. */
interface SeatMoment {
  readonly marks: SeatMarks;
  readonly folder: string;
  readonly at: number;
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

/** Whether a lookup at `at` came a settling time after the seat last drew, or its screen opened. */
function isSettledAt(marks: SeatMarks, at: number): boolean {
  const drewAt = marks.lastOutputAt ?? marks.openedAt;
  if (drewAt === undefined) {
    return false;
  }
  // A draw the clock now puts in the future came before a step back: it is not recent by any clock it can be read by.
  return at < drewAt || at - drewAt >= SETTLE_MS;
}

/** Whether the lookup made at `looked` still answers for the seat at `now`; otherwise it is looked up again. */
function isLookKept(looked: SeatMoment | undefined, now: SeatMoment): boolean {
  if (looked === undefined || looked.folder !== now.folder || !isSameMarks(looked.marks, now.marks)) {
    return false;
  }
  const age = now.at - looked.at;
  return age >= 0 && age < LATE_MS && isSettledAt(looked.marks, looked.at);
}

export type { SeatMarks, SeatMoment };
export { isLookKept, LATE_MS, SETTLE_MS };
