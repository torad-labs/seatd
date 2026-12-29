import type { SeatName } from "#kernel/seat-name.ts";
import type { FileIdentity } from "./process-observation.types.ts";
import { runtimeRolloutOf, runtimeSharingOf } from "./process-rollout.adapter.ts";
import { neighboursOf, rememberSessionOf, workDirOf } from "./seat-neighbours.adapter.ts";
import { isPresent } from "./transcript-bytes.adapter.ts";
import { resolveDirectory } from "./transcript-files.ts";
import {
  createTranscriptLocator,
  type DayFoldersLayout,
  findPinnedRollout,
  type SeatProcess,
  type TranscriptLookup,
} from "./transcript-locator.adapter.ts";
import type {
  FoundRollout,
  RecordedSession,
  RolloutContender,
  RolloutState,
  TranscriptAdapterDeps,
} from "./transcript-seats.types.ts";

/** A pinned rollout never moves, so its path is remembered; this bounds the memory. */
const ROLLOUT_PATH_CAP = 256;

// The pump locates a transcript once a second per unconfirmed delivery, and finding a pinned rollout
// walks every rollout on disk. The path of a session's rollout never changes once it exists.
function locatePinnedRollout(
  state: RolloutState,
  layout: DayFoldersLayout,
  lookup: TranscriptLookup,
): string | undefined {
  const { sessionId } = lookup;
  if (sessionId === undefined) {
    return undefined;
  }
  const { rolloutPaths } = state;
  const key = `${layout.roots.join("\0")}\0\0${sessionId}`;
  // A remembered rollout that cannot be read is still the seat's: the poll that reads it says it is unreadable.
  const known = rolloutPaths.get(key);
  if (known !== undefined && isPresent(known)) {
    return known;
  }
  rolloutPaths.delete(key);
  const found = findPinnedRollout(layout, lookup);
  if (found !== undefined) {
    if (rolloutPaths.size >= ROLLOUT_PATH_CAP) {
      rolloutPaths.clear();
    }
    rolloutPaths.set(key, found);
  }
  return found;
}

/**
 * Whether another process could have written the rollout: the one its session's rollout is, when that
 * is on disk, since a process in a session writes that session's rollout; otherwise any it could have
 * begun from its start.
 */
function couldHaveWritten(
  state: RolloutState,
  contender: RolloutContender,
  rollout: { readonly path: string; readonly sessionId: string | undefined },
): boolean {
  const { session, start } = contender;
  if (session !== undefined) {
    if (session.lookup.sessionId === rollout.sessionId) {
      return true;
    }
    const its = locatePinnedRollout(state, session.layout, session.lookup);
    if (its !== undefined) {
      return its === rollout.path || resolveDirectory(its) === resolveDirectory(rollout.path);
    }
  }
  return start !== undefined && state.locator.couldHaveBegun(rollout.path, start);
}

/** What a rollout lookup asks: the seat's folders and declared directory and session, and its process. */
interface RolloutQuery {
  readonly layout: DayFoldersLayout;
  readonly lookup: TranscriptLookup;
  readonly own: SeatProcess | undefined;
  /** Whether the folders are still the ones the process uses, asked before a session found in them is recorded. */
  isCurrent(): boolean;
}

/**
 * An explicit pin is authoritative unless another live process is bound to its session or visibly
 * writes its file; merely overlapping start windows do not invalidate that pin. A runtime candidate
 * needs complete competing descriptor scans as well: an incomplete scan cannot promote it to a pin.
 * An exited one's session is not shared: the seat may have resumed its earlier process's session.
 */
function pinnedRollout(
  state: RolloutState,
  seat: SeatName,
  found: {
    readonly query: RolloutQuery;
    readonly pinned: string;
    readonly sessionId: string;
    readonly evidence:
      | { readonly kind: "pin" }
      | { readonly kind: "runtime"; readonly identity: FileIdentity };
  },
): FoundRollout | undefined {
  const { layout, lookup, own } = found.query;
  const neighbours = neighboursOf(state, seat, { layout, workDir: lookup.workDir, own });
  const target: { readonly path: string; identity?: FileIdentity } = { path: found.pinned };
  if (found.evidence.kind === "runtime") {
    target.identity = found.evidence.identity;
  }
  const sharing = runtimeSharingOf(state.deps, seat, target);
  const isShared =
    neighbours.kind === "unknown" ||
    sharing === "unavailable" ||
    sharing === "shared" ||
    (sharing === "unknown" && found.evidence.kind === "runtime") ||
    neighbours.contenders.some(
      ({ session }) => session?.isRunning === true && session.lookup.sessionId === found.sessionId,
    );
  if (isShared) {
    return undefined;
  }
  return { path: found.pinned, sessionId: found.sessionId, process: undefined };
}

/**
 * Without a pin, the seat's process takes the rollout its start began: the earliest created in its
 * window, in the directory it works in, in the folders it looks in. Nothing on disk says which process
 * began a rollout, so that one is refused when any other process could have written it, and messaging
 * goes unverifiable and status reads the screen rather than guess. A refusal is not remembered, since
 * the next rollout written, or a neighbour's session found, can settle it. A rollout the seat alone could
 * have written is its own: the daemon is told its session, which then pins it, and the process is
 * bound to it, after it exits as while it runs.
 */
function rolloutOfStart(
  state: RolloutState,
  seat: SeatName,
  query: RolloutQuery & { readonly own: SeatProcess },
): FoundRollout | undefined {
  const { layout, lookup, own: seatProcess, isCurrent } = query;
  const neighbours = neighboursOf(state, seat, { layout, workDir: lookup.workDir, own: seatProcess });
  if (neighbours.kind === "unknown") {
    return undefined;
  }
  const { ownPlace, contenders } = neighbours;
  if (ownPlace.kind === "nowhere") {
    return undefined;
  }
  const [own] = state.locator.findRolloutsOfProcesses(ownPlace.layout, {
    homeDir: state.deps.homeDir,
    seats: [{ workDir: workDirOf(ownPlace, lookup.workDir), process: seatProcess }],
  });
  if (own === undefined) {
    return undefined;
  }
  const sessionId = state.locator.rolloutSessionIdOf(own);
  if (contenders.some((contender) => couldHaveWritten(state, contender, { path: own, sessionId }))) {
    return undefined;
  }
  if (sessionId !== undefined) {
    bindSession(state, seat, { sessionId, process: seatProcess, pinnedId: lookup.sessionId, isCurrent });
  }
  return { path: own, sessionId, process: seatProcess };
}

/**
 * Binds the process to the session its start found, and tells the daemon when that is not the session already pinned.
 * One that is not pinned is neither bound nor told when the folders it was found in are no longer the process's.
 */
function bindSession(
  state: RolloutState,
  seat: SeatName,
  bound: {
    readonly sessionId: string;
    readonly process: SeatProcess;
    readonly pinnedId: string | undefined;
    isCurrent(): boolean;
  },
): void {
  const { sessionId, process } = bound;
  const isNew = sessionId !== bound.pinnedId;
  if (isNew && !bound.isCurrent()) {
    return;
  }
  rememberSessionOf(state, seat, { process, sessionId });
  if (isNew) {
    tellRunningSession(state.deps, { seat, sessionId, process });
  }
}

/** Only proven runtime exclusivity bypasses start contention; incomplete own scans retain pin/start discovery. */
export function locateRollout(
  state: RolloutState,
  seat: SeatName,
  options: {
    readonly layout: DayFoldersLayout;
    readonly lookup: TranscriptLookup;
    isCurrent(): boolean;
  },
): FoundRollout | undefined {
  const { layout, lookup, isCurrent } = options;
  const own = processOf(state.deps, seat);
  if (own !== undefined) {
    const runtime = runtimeRolloutOf(state, { layout, homeDir: lookup.homeDir, process: own });
    if (runtime.kind === "ambiguous") {
      return undefined;
    }
    if (runtime.kind === "known") {
      const found = pinnedRollout(state, seat, {
        query: { layout, lookup, own, isCurrent },
        pinned: runtime.file.path,
        sessionId: runtime.sessionId,
        evidence: { kind: "runtime", identity: runtime.file },
      });
      if (found === undefined) {
        return undefined;
      }
      bindSession(state, seat, {
        sessionId: runtime.sessionId,
        process: own,
        pinnedId: lookup.sessionId,
        isCurrent,
      });
      return { ...found, process: own };
    }
  }
  const pinned = locatePinnedRollout(state, layout, lookup);
  if (pinned !== undefined && lookup.sessionId !== undefined) {
    return pinnedRollout(state, seat, {
      query: { layout, lookup, own, isCurrent },
      pinned,
      sessionId: lookup.sessionId,
      evidence: { kind: "pin" },
    });
  }
  if (own === undefined) {
    return undefined;
  }
  return rolloutOfStart(state, seat, { layout, lookup, own, isCurrent });
}

/** Hands the session on to be recorded. A failure to record it costs the lookup nothing: it is tried again next look. */
export function tellRunningSession(
  deps: TranscriptAdapterDeps,
  found: { readonly seat: SeatName; readonly sessionId: string; readonly process: SeatProcess },
): void {
  try {
    deps.recordRunningSession?.(found.seat, found.sessionId, found.process);
  } catch (error) {
    // The recorder reports its own failures; locate never throws.
    deps.logger?.warn("recording running session failed", {
      seat: found.seat,
      sessionId: found.sessionId,
      error,
    });
  }
}

/** The seat's running process; undefined when it has none, or it cannot be read. */
export function processOf(deps: TranscriptAdapterDeps, seat: SeatName): SeatProcess | undefined {
  try {
    return deps.getProcess?.(seat);
  } catch (error) {
    deps.logger?.warn("reading running process for transcript lookup failed", { seat, error });
    return undefined;
  }
}

export function createRolloutState(deps: TranscriptAdapterDeps): RolloutState {
  return {
    deps,
    locator: createTranscriptLocator(),
    rolloutPaths: new Map<string, string>(),
    sessionsOfProcesses: new Map<string, string>(),
    recordedSessions: new Map<SeatName, RecordedSession>(),
  };
}
