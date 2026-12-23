import { seatNameAt } from "@seatd/client/seat-naming";
import { templatePathOf } from "#adapters/transcripts/path-template.policy.ts";
import type { DeclarationRepository } from "#features/declarations/declaration.repository.ts";
import type { HarnessProfile, SessionNaming } from "#features/harnesses/harness.types.ts";
import { launchNameIn, launchNamingOf, namingEntryOf } from "#features/harnesses/session-naming.policy.ts";
import { namedEntriesIn, personNameOf } from "#features/harnesses/session-person-name.policy.ts";
import type { SeatSessionNames } from "#features/names/seat-session-names.port.ts";
import type { SessionNameLines } from "#features/names/session-name-lines.port.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { SeatMarks } from "./session-look.policy.ts";
import { createSessionLookups, folderMarksOf, type SessionLookups, seatMarksOf } from "./session-lookups.ts";

/*
 * Each running seat's harness session as the names that follow it read it (33-session-names.md sections 2 to 4):
 * the session the seat's process runs, as its transcript lookup binds it (26-session-identity.md), the file its
 * harness keeps its names in, as its profile's `sessions.name` says, and the names that file holds, read as it grows.
 * The watch's reads look a seat's session up again when the seat or its folder changed, and once a minute
 * (session-lookups.ts).
 */

const KIBIBYTE = 1024;
const MEBIBYTE: number = KIBIBYTE * KIBIBYTE;
const INDEX_MEBIBYTES = 4;
/** A transcript holds its session's names anywhere, so a first read takes its last stretch, where a rename lands. */
const FIRST_TRANSCRIPT_BYTES: number = MEBIBYTE;
/** A shared index is small and its first line for a session matters, so it is read whole. */
const FIRST_INDEX_BYTES: number = INDEX_MEBIBYTES * MEBIBYTE;
const TRANSCRIPT_SUFFIX = /\.jsonl$/u;
/** A session name with none of these makes no seat name: nothing of it would be left. */
const NAME_CHARACTER = /[A-Za-z0-9_.]/u;

/** The session a seat's process runs, and where its harness keeps the session's names. */
interface NamedSession {
  readonly naming: SessionNaming;
  readonly sessionId: string;
  readonly file: string;
}

interface SeatSessionNamesParts {
  readonly seats: SeatService;
  /** When each seat's screen was opened and its program last drew, as the screens keep them. */
  activityOf(
    seat: SeatName,
  ): { readonly openedAt: number; readonly lastOutputAt: number | undefined } | undefined;
  /** The session an operator bound the seat to, as its binding row says it, if any. */
  bindingOf(seat: SeatName): string | undefined;
  /** A seat's harness, as its executable is (16-provider-profiles.md). */
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  readonly transcripts: {
    readForNaming(
      seat: SeatName,
      shouldLocate: boolean,
    ): { readonly path: string | undefined; readonly sessionId: string | undefined };
  };
  /** The environment a seat's process was launched with, which its profile's path templates read. */
  envOf(seat: SeatName): Readonly<Record<string, string>>;
  readonly homeDir: string;
  readonly lines: SessionNameLines;
  readonly declarations: Pick<DeclarationRepository, "list" | "get" | "marks">;
  now(): number;
}

interface NamesState {
  readonly parts: SeatSessionNamesParts;
  /** The names each file held so far, by session, oldest first. */
  readonly names: Map<string, Map<string, string[]>>;
  /** The names seatd wrote for each seat, which are the seat's and never a person's. */
  readonly written: Map<SeatName, Set<string>>;
  /** The sessions seatd found named, or named itself, by seat: each is named once. */
  readonly named: Map<SeatName, string>;
  /** Each running seat's session as the watch last looked it up. */
  readonly lookups: SessionLookups<NamedSession | undefined>;
}

/** The seat's session, looked up in full: its process, its transcript and where its names are kept. */
function lookSession(parts: SeatSessionNamesParts, seat: SeatName): NamedSession | undefined {
  const naming = parts.harnessOf(seat)?.sessionNaming;
  if (naming === undefined) {
    return undefined;
  }
  const { sessionId: running, path } = parts.transcripts.readForNaming(seat, naming.file.kind !== "shared");
  if (naming.file.kind === "shared") {
    if (running === undefined) {
      return undefined;
    }
    // A template whose expansion is refused (a `.`/`..` segment, a placeholder in a launch value) names no file.
    const file = templatePathOf(naming.file.path, { homeDir: parts.homeDir, env: parts.envOf(seat) });
    if (file === undefined) {
      return undefined;
    }
    return { naming, sessionId: running, file };
  }
  if (path === undefined) {
    return undefined;
  }
  // A processRecords transcript is the file `<session>.jsonl` (16-provider-profiles.md, Transcripts).
  const sessionId = running ?? path.slice(path.lastIndexOf("/") + 1).replace(TRANSCRIPT_SUFFIX, "");
  return { naming, sessionId, file: path };
}

/** The seat's session, as the watch last looked it up unless the seat changed since. */
function sessionOf(state: NamesState, seat: SeatName): NamedSession | undefined {
  return state.lookups.of(seat);
}

/** The names the session's file holds for it, oldest first, the file read as far as it has grown. */
function namesOf(state: NamesState, session: NamedSession): readonly string[] {
  const { file, naming } = session;
  let firstBytes = FIRST_TRANSCRIPT_BYTES;
  if (naming.file.kind === "shared") {
    firstBytes = FIRST_INDEX_BYTES;
  }
  const lines = state.parts.lines.newLines(file, { firstBytes }) ?? [];
  let bySession = state.names.get(file);
  if (bySession === undefined) {
    bySession = new Map();
    state.names.set(file, bySession);
  }
  for (const entry of namedEntriesIn(naming, lines)) {
    const kept = bySession.get(entry.session) ?? [];
    kept.push(entry.name);
    bySession.set(entry.session, kept);
  }
  return bySession.get(session.sessionId) ?? [];
}

function seatNamesOf(state: NamesState, seat: SeatName): ReadonlySet<string> {
  return new Set([...state.parts.seats.namesOf(seat), ...(state.written.get(seat) ?? [])]);
}

function personNameOfSeat(state: NamesState, seat: SeatName): string | undefined {
  const session = sessionOf(state, seat);
  if (session === undefined) {
    return undefined;
  }
  const person = personNameOf(session.naming, {
    names: namesOf(state, session),
    seatNames: seatNamesOf(state, seat),
  });
  if (person === undefined) {
    return undefined;
  }
  // The name the launch's own arguments set is the launch speaking, never a person's naming: a seat its starter
  // launched with `-n eli` keeps the name it was declared as while the session's newest is still eli. A restart
  // holds too, since the adoption reads the same launch from the holder's tag (33-session-names.md section 2).
  const launched = state.parts.seats.summary(seat)?.launch?.argv;
  if (launched !== undefined && launchNameIn(session.naming, launched) === person) {
    return undefined;
  }
  return person;
}

/** Writes `name` as the session's newest, in its file, as the seat's own. */
function nameSession(
  state: NamesState,
  seat: SeatName,
  options: { readonly session: NamedSession | undefined; readonly name: SeatName },
): boolean {
  const { session, name } = options;
  if (session === undefined) {
    return false;
  }
  const now = new Date(state.parts.now()).toISOString();
  const line = namingEntryOf(session.naming, { name, session: session.sessionId, now });
  if (!state.parts.lines.append(session.file, line)) {
    return false;
  }
  const written = state.written.get(seat) ?? new Set();
  written.add(name);
  state.written.set(seat, written);
  state.named.set(seat, session.sessionId);
  return true;
}

/**
 * A seat whose launch named no session, a harness that takes no name at launch or a program sharing its profile as
 * an alias, has its session named after the seat once seatd has found the session, unless it holds one of the
 * seat's names already or a person's, or seatd could not read far enough back to tell.
 */
function nameNewSession(state: NamesState, seat: SeatName): void {
  const session = sessionOf(state, seat);
  const executable = state.parts.seats.executableOf(seat);
  if (session === undefined || executable === undefined) {
    return;
  }
  if (launchNamingOf(state.parts.harnessOf(seat), executable) !== undefined) {
    return;
  }
  if (state.named.get(seat) === session.sessionId) {
    return;
  }
  const names = namesOf(state, session);
  if (names.length === 0 && !state.parts.lines.isReadFromStart(session.file)) {
    // The first read took only the file's last stretch, as after a restart: a name a person gave the session earlier
    // may lie before it, and naming the session now would put the seat's name over theirs.
    return;
  }
  const seatNames = seatNamesOf(state, seat);
  const isNamed =
    names.some((name) => seatNames.has(name)) ||
    personNameOf(session.naming, { names, seatNames }) !== undefined;
  if (isNamed) {
    state.named.set(seat, session.sessionId);
    return;
  }
  nameSession(state, seat, { session, name: state.parts.seats.nameOf(seat) });
}

/** Every name a seat other than `seat` holds or answers to, and every declared one, which a new name counts past. */
function takenBesides(state: NamesState, seat: SeatName): ReadonlySet<string> {
  const { seats, declarations } = state.parts;
  const own = new Set<string>(seats.namesOf(seat));
  const taken = new Set<string>();
  for (const row of seats.list()) {
    for (const name of [row.seat, ...seats.namesOf(row.seat)]) {
      taken.add(name);
    }
  }
  for (const declared of declarations.list()) {
    if (declared.ok) {
      taken.add(declared.value.seat);
    }
  }
  return new Set([...taken].filter((name) => !own.has(name)));
}

async function seatNameFor(
  state: NamesState,
  seat: SeatName,
  session: string,
): Promise<SeatName | undefined> {
  const workDir = state.parts.seats.summary(seat)?.workDir;
  if (workDir === undefined || !NAME_CHARACTER.test(session)) {
    return undefined;
  }
  const name = await seatNameAt({ cwd: workDir, session, taken: takenBesides(state, seat) });
  const parsed = parseSeatName(name);
  if (!parsed.ok) {
    return undefined;
  }
  return parsed.value;
}

/** The running seats whose harness names sessions: a seat on a terminal, not ended, with `sessions.name`. */
function namedSeats(state: NamesState): readonly SeatName[] {
  const { seats, harnessOf } = state.parts;
  const rows = seats.list();
  const running = rows
    .filter((row) => !(row.hasExited || row.isPipe) && seats.isAlive(row.seat))
    .map((row) => row.seat)
    .filter((seat) => harnessOf(seat)?.sessionNaming !== undefined);
  // The watch reads the seats once each period, so each reading begins one.
  state.lookups.beginPeriod({ running, folders: folderMarksOf(rows, state.parts.declarations.marks()) });
  return running;
}

/** The sessions of running seats, and their names, as the names that follow them read them. */
function createSeatSessionNames(parts: SeatSessionNamesParts): SeatSessionNames {
  const lookups = createSessionLookups({
    marksOf: (seat: SeatName): SeatMarks => seatMarksOf(parts, seat),
    look: (seat: SeatName): NamedSession | undefined => lookSession(parts, seat),
    now: (): number => parts.now(),
  });
  const state: NamesState = { parts, names: new Map(), written: new Map(), named: new Map(), lookups };
  return {
    seats: (): readonly SeatName[] => namedSeats(state),
    personNameOf: (seat: SeatName): string | undefined => personNameOfSeat(state, seat),
    // A rename is rare and writes to the session's file, so it looks the session up afresh.
    nameSession: (seat: SeatName, name: SeatName): boolean =>
      nameSession(state, seat, { session: lookSession(parts, seat), name }),
    nameNewSession: (seat: SeatName): void => {
      nameNewSession(state, seat);
    },
    seatNameFor: (seat: SeatName, session: string): Promise<SeatName | undefined> =>
      seatNameFor(state, seat, session),
  };
}

export type { SeatSessionNamesParts };
export { createSeatSessionNames };
