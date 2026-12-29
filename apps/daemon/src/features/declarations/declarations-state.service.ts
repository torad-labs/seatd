import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DeclarationRepository } from "./declaration.repository.ts";
import type { StoredDeclaration } from "./declaration.types.ts";
import type { DeclarationsFailure } from "./declarations-failure.service.ts";
import { recordableSessionId } from "./declarations-validation.service.ts";
import type { HarnessRules } from "./harness-rules.port.ts";
import type { LiveSessionRegistry } from "./live-session-registry.port.ts";
import type { RunningSessionPort } from "./running-session.port.ts";
import type { SeatControl, SeatStartOutcome, SeatStartRequest } from "./seat-control.port.ts";

/** The newest process this service started for a seat, and the row it was launched from. */
interface LaunchedRow {
  readonly pid: number;
  readonly declaration: StoredDeclaration;
}

/**
 * Whether a row still declares what the seat's newest process was launched from. The session aside:
 * that is what this service records as the seat runs, so it changes under a row nobody re-declared,
 * and the session a live seat runs wins over one stored for it. A row removed, or re-declared as any
 * other provider, folder, flags or endpoint, describes another seat, or none.
 */
function isLaunchedFrom(state: DeclarationsState, declaration: StoredDeclaration): boolean {
  const launched = state.launchedRows.get(declaration.seat)?.declaration;
  return (
    launched !== undefined &&
    isSameDeclaration(
      { ...declaration, harnessSessionId: undefined },
      { ...launched, harnessSessionId: undefined },
    )
  );
}

/**
 * Whether the process is the newest one this service started for the seat. One the host's spawn
 * verb started, or an earlier one of this service's, runs a conversation of its own.
 */
function isNewestLaunch(
  state: DeclarationsState,
  seat: SeatName,
  process: { readonly pid: number } | undefined,
): boolean {
  return process !== undefined && state.launchedRows.get(seat)?.pid === process.pid;
}

/**
 * Whether the process is one the daemon took over rather than started: the seat's live process, begun before this
 * service began with the daemon run. Nothing this run starts begins before it, so such a process was handed to this
 * daemon, by the terminal holder or by a pipe seat's caller registering it again, and either proved it the seat's own
 * (the holder's tag and the seat's token, or the token and scope the caller registered it with).
 */
function isTakenOver(
  state: DeclarationsState,
  seat: SeatName,
  process: { readonly pid: number; readonly startedAtMs: number },
): boolean {
  return (
    process.startedAtMs < state.runStartedAt &&
    state.seats.isAlive(seat) &&
    state.seats.pidOf(seat) === process.pid
  );
}

/**
 * Records the session a live seat was found running. Undefined records that no session is known.
 * The row is read again first: one removed meanwhile stays removed, and a damaged one is left as
 * the operator will find it.
 */
function recordSession(state: DeclarationsState, seat: SeatName, sessionId: string | undefined): void {
  const read = state.repository.get(seat);
  if (read === undefined || !read.ok || read.value.harnessSessionId === sessionId) {
    return;
  }
  state.repository.put({ ...read.value, harnessSessionId: sessionId, updatedAt: state.clock.now() });
  state.recordedSessions.add(seat);
}

/** Records a session the seat's newest process runs, onto the row that process was launched from alone. */
function recordOntoLaunchedRow(
  state: DeclarationsState,
  seat: SeatName,
  sessionId: string | undefined,
): void {
  const read = state.repository.get(seat);
  if (read === undefined || !read.ok) {
    return;
  }
  if (isLaunchedFrom(state, read.value)) {
    recordSession(state, seat, sessionId);
  }
}

/**
 * What every verb of the declarations service works on: the ports it was given, and the one piece of
 * memory it keeps. The verbs are functions of this state, so each can be read alone.
 */
export interface DeclarationsState {
  readonly repository: DeclarationRepository;
  readonly seats: SeatControl;
  readonly clock: Clock;
  /** Mints the session id a fresh start pins its seat to, for a harness that pins one (§3.3). */
  readonly ids: IdSource;
  /** The session a live seat runs now, which restart asks for before it stops a seat whose harness asks (§3.3). */
  readonly runningSessions: RunningSessionPort;
  /** What each provider's harness is: its sessions, wake text and endpoint (docs/harness-profiles.md). */
  readonly harnesses: HarnessRules;
  /** Live external processes that have registered a session and must not be duplicated by resume. */
  readonly sessionRegistry: LiveSessionRegistry;
  /** Where a wake that could not be written is reported; the verb's answer only says it was not sent. */
  readonly logger: Logger;
  /** Each seat's newest process this service started, and the row it was launched from. */
  readonly launchedRows: Map<SeatName, LaunchedRow>;
  /**
   * The seats whose row a declare changed in this run, a field other than the session, or a new row, since their
   * newest process began. Such a row says what the next start runs, so no session a process the daemon took over runs
   * is recorded onto it; a process this service launched is held to the row it was launched from instead. A process
   * launched from the row clears it.
   */
  readonly declaredAnew: Set<SeatName>;
  /** The seats whose row names a session this service recorded, one their process ran, rather than one declared. */
  readonly recordedSessions: Set<SeatName>;
  /** When this service began, with the daemon run: a seat's live process begun earlier is one the daemon took over. */
  readonly runStartedAt: number;
  /** The longest name a new seat may have under the daemon's root, as its inbox socket allows; absent, 64 bytes. */
  readonly nameMaxBytes?: number | undefined;
}

/**
 * One admission attempt: the declaration it was built from, what it asks the seat service for, the
 * session the launched process runs, and the warnings its answer carries.
 */
export interface Launch {
  /** The row the process is launched from, and the only one its session may be recorded onto. */
  readonly declaration: StoredDeclaration;
  readonly request: SeatStartRequest;
  readonly sessionId: string | undefined;
  readonly warnings: readonly string[];
}

/** How a start builds each attempt from the row as it stands just before it. */
export type LaunchFrom = (declaration: StoredDeclaration) => Result<Launch, DeclarationsFailure>;

/** A seat the seat service admitted and started, and the declaration it was started from. */
export interface Launched {
  readonly outcome: SeatStartOutcome;
  readonly declaration: StoredDeclaration;
  readonly warnings: readonly string[];
}

/**
 * Whether two reads of a seat's row declare the same template: every field a start is built from,
 * the timestamps aside, so a row re-declared with nothing changed is still the one a start was built
 * from, and a row whose provider, folder, flags or session changed is not.
 */
export function isSameDeclaration(read: StoredDeclaration, built: StoredDeclaration): boolean {
  const readEnv = Object.entries(read.env ?? {});
  const builtEnv = built.env ?? {};
  return (
    read.seat === built.seat &&
    read.provider === built.provider &&
    read.workDir === built.workDir &&
    read.model === built.model &&
    read.effort === built.effort &&
    read.harnessSessionId === built.harnessSessionId &&
    read.endpoint === built.endpoint &&
    read.group === built.group &&
    read.work === built.work &&
    readEnv.length === Object.keys(builtEnv).length &&
    readEnv.every(([key, value]) => Object.hasOwn(builtEnv, key) && builtEnv[key] === value) &&
    read.extraArgs.length === built.extraArgs.length &&
    read.extraArgs.every((arg, index) => arg === built.extraArgs[index])
  );
}

/** Stores a row somebody declared. A session it changes is theirs, no longer one this service recorded. */
export function putDeclared(state: DeclarationsState, declaration: StoredDeclaration): void {
  const before = state.repository.get(declaration.seat);
  state.repository.put(declaration);
  if (before?.ok !== true || before.value.harnessSessionId !== declaration.harnessSessionId) {
    state.recordedSessions.delete(declaration.seat);
  }
}

/**
 * Whether nobody re-declared a seat between two reads of its row: it declares the same template, the session aside
 * when this service recorded the one it names now, as it does while a stopped seat's process ends.
 */
export function isDeclaredAsBefore(
  state: DeclarationsState,
  reads: { readonly before: StoredDeclaration; readonly now: StoredDeclaration },
): boolean {
  const { before, now } = reads;
  if (state.recordedSessions.has(now.seat)) {
    return isSameDeclaration({ ...now, harnessSessionId: before.harnessSessionId }, before);
  }
  return isSameDeclaration(now, before);
}

/**
 * Records the harness session a seat now runs, once its spawn succeeded, so its transcript is found
 * by it and a later resume continues it, in place of one the seat no longer runs. Only onto the
 * declaration the process was launched from: a row removed or re-declared while the seat was
 * starting now describes another seat, or none, and the session of this process is not its own.
 * That declaration is kept with the process's pid, so a session found running later is recorded
 * onto it alone too.
 */
export function recordLaunchedSession(
  state: DeclarationsState,
  launch: Launch,
  process: { readonly pid: number },
): void {
  const { declaration } = launch;
  state.launchedRows.set(declaration.seat, { pid: process.pid, declaration });
  const read = state.repository.get(declaration.seat);
  if (read === undefined || !read.ok) {
    return;
  }
  if (isDeclaredAsBefore(state, { before: declaration, now: read.value })) {
    state.declaredAnew.delete(declaration.seat);
    recordSession(state, declaration.seat, launch.sessionId);
  }
}

/**
 * The declaration a restart of a live seat resumes from, for a harness whose start pins no session:
 * the stored one, with the session the
 * seat runs now recorded in it when that can be found, so the resume continues the conversation the
 * seat is in rather than one an earlier start left behind (§3.3). Only a session found from the
 * process this service started last for the seat, and only while the row is still the one that
 * process was launched from. A process started otherwise, as the host's spawn verb starts one, runs
 * a conversation of its own wherever it was launched, and a row re-declared since starts from what it
 * names: neither is recorded or resumed, and the restart plans from the row as it stands.
 */
export function withRunningSession(
  state: DeclarationsState,
  declaration: StoredDeclaration,
): StoredDeclaration {
  if (!isLaunchedFrom(state, declaration)) {
    return declaration;
  }
  const found = state.runningSessions.sessionOf(declaration.seat);
  const running = recordableSessionId(found?.sessionId);
  if (
    running === undefined ||
    running === declaration.harnessSessionId ||
    !isNewestLaunch(state, declaration.seat, found?.process)
  ) {
    return declaration;
  }
  recordOntoLaunchedRow(state, declaration.seat, running);
  return { ...declaration, harnessSessionId: running };
}

/**
 * Records the session a live seat's process was found running, when that process is the seat's own: the newest this
 * service started, onto the row it was launched from, or one the daemon took over, onto the seat's row unless a declare
 * changed a field of it other than the session since. Either way a row declared again with only another session takes
 * the session the process runs, which is what ran.
 */
export function recordRunningSession(
  state: DeclarationsState,
  seat: SeatName,
  found: {
    readonly sessionId: string;
    readonly process: { readonly pid: number; readonly startedAtMs: number };
  },
): void {
  const recordable = recordableSessionId(found.sessionId);
  if (recordable === undefined) {
    return;
  }
  if (isNewestLaunch(state, seat, found.process)) {
    recordOntoLaunchedRow(state, seat, recordable);
  } else if (!state.declaredAnew.has(seat) && isTakenOver(state, seat, found.process)) {
    recordSession(state, seat, recordable);
  }
}
