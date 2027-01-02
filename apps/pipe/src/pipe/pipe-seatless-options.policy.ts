/*
 * The options of a program its starter runs for itself (`seatd-pipe --no-seat`), which no other launch takes.
 */

/** The first word of a launch its starter makes for itself: the program gets no seat and no daemon hears of it. */
const SEATLESS_MODE_FLAG = "--no-seat";

const PID = /^[1-9]\d{0,9}$/u;

interface SeatlessOptions {
  isSeatless?: boolean;
  /** The folder a seatless program runs in. Its launcher may be started in another. */
  programCwd?: string;
  /** The folder a seatless launch keeps its journal in, beside those of the launches before it. */
  journals?: string;
  /** What the journals of that folder may hold together, in place of `SEATD_PIPE_JOURNAL_BYTES`. */
  journalBytes?: string;
  /** Whether the program is given no input at all, as from `/dev/null`, and not a pipe that ends at once. */
  hasNoInput?: boolean;
  /** Whether descriptor 3, which the launcher was given, is handed to the program. */
  hasChannel?: boolean;
  /** The process the launch ends with, its starter: nothing of the program is left once that is gone. */
  endWith?: string;
  /** Whether a stop is sent to the launcher's whole group, and so has reached the program by itself. */
  isStoppedAsGroup?: boolean;
}

/** These among everything a command line gave. */
interface TakenOptions extends SeatlessOptions {
  readonly terminal?: unknown;
  readonly window?: unknown;
  readonly tags: readonly string[];
  readonly extraSettings: readonly string[];
}

/** What only a seatless launch takes. */
const SEATLESS_OPTIONS = [
  "isSeatless",
  "programCwd",
  "journals",
  "journalBytes",
  "hasNoInput",
  "hasChannel",
  "endWith",
  "isStoppedAsGroup",
] as const;

function hasSeatlessOption(taken: SeatlessOptions): boolean {
  return SEATLESS_OPTIONS.some((name) => taken[name] !== undefined);
}

function isAbsentOrAbsolute(folder: string | undefined): boolean {
  return folder === undefined || folder.startsWith("/");
}

/**
 * A seatless launch takes its own options and a terminal, and nothing that names a seat, a daemon, an adapter or a
 * record of another kind. Its folders are absolute, since its launcher need not run in its starter's.
 */
function validSeatless(taken: TakenOptions, first: string | undefined): boolean {
  const { programCwd, journals, hasNoInput, hasChannel, endWith, isStoppedAsGroup, terminal, window } = taken;
  const own = new Set<string>([...SEATLESS_OPTIONS, "terminal", "window", "tags", "extraSettings"]);
  return (
    first === SEATLESS_MODE_FLAG &&
    isAbsentOrAbsolute(programCwd) &&
    isAbsentOrAbsolute(journals) &&
    (endWith === undefined || PID.test(endWith)) &&
    (isStoppedAsGroup === undefined || (endWith === undefined && terminal === undefined)) &&
    ((terminal ?? window) === undefined || (hasNoInput ?? hasChannel) === undefined) &&
    taken.tags.length + taken.extraSettings.length === 0 &&
    Object.entries(taken).every(([name, option]) => option === undefined || own.has(name))
  );
}

export type { SeatlessOptions };
export { hasSeatlessOption, SEATLESS_MODE_FLAG, validSeatless };
