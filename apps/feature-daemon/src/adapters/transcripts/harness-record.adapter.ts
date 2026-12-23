import type { SeatName } from "#kernel/seat-name.ts";
import type { ProcessRecordsLayout, SeatProcess, TranscriptLookup } from "./transcript-locator.adapter.ts";
import type { RecordedSession, RolloutState } from "./transcript-seats.types.ts";

function isSameProcess(left: RecordedSession["process"], right: SeatProcess): boolean {
  return left.pid === right.pid && left.startedAtMs === right.startedAtMs;
}

/** Hands the session on to be recorded. A failure to record it costs the lookup nothing. */
function tellRecordedSession(state: RolloutState, seat: SeatName, recorded: RecordedSession): void {
  try {
    state.deps.recordRunningSession?.(seat, recorded.sessionId, recorded.process);
  } catch (error) {
    // The recorder reports its own failures; locate never throws.
    state.deps.logger?.warn("recording running session from harness record failed", {
      seat,
      sessionId: recorded.sessionId,
      error,
    });
  }
}

/**
 * The process whose record names the session a seat runs. A harness that records its session under its pid
 * (Claude Code's `~/.claude/sessions/<pid>.json`) does so under its own pid, which is the seat's leader only when the
 * seat launched it directly. A seat whose leader is a wrapper that runs the harness as a child, as a seat shell
 * wrapper does through `bash -ic`, has the record under that child's pid, and a look by the leader's pid alone found
 * none, so every message to such a seat ended `transcript-missing` (thirteen lead seats on November 19, 2026). The
 * leader's own record wins. Failing that, the one direct child in the seat's
 * scope whose record passes the same checks is the harness. None, or more than one, is no answer: the lookup then goes
 * on as before, never guessing between two.
 */
export function harnessProcessOf(
  state: RolloutState,
  query: {
    readonly layout: ProcessRecordsLayout;
    readonly lookup: TranscriptLookup;
    readonly process: SeatProcess;
  },
): SeatProcess {
  const { layout, lookup, process } = query;
  const recordOf = (candidate: SeatProcess): boolean =>
    state.locator.readProcessRecord(layout, {
      homeDir: lookup.homeDir,
      workDir: lookup.workDir,
      process: candidate,
    }) !== undefined;
  if (recordOf(process)) {
    return process;
  }
  const observation = state.deps.processObserver.observe(process, { isFresh: false });
  if (observation.kind === "unknown") {
    return process;
  }
  const leader = observation.processes.find((entry) => entry.pid === process.pid);
  const recorded = (leader?.children ?? [])
    .map((pid): SeatProcess => ({ ...process, pid }))
    .filter((child) => recordOf(child));
  const [only] = recorded;
  if (recorded.length !== 1 || only === undefined) {
    return process;
  }
  return only;
}

/**
 * The transcript of the session a seat's live process runs, as the record its harness keeps under its pid names it
 * now, or, when that record cannot be read this look, as it last named it for this same process. The launch's guess
 * answers neither: undefined only while this process's record has never named a session. A session the record names
 * that the seat's stored one is not is handed on to be recorded on every look until the recording lands: a refused
 * recording (a re-declare changed another field) repeats as a no-op, and the doc lets the next look try again.
 */
export function recordedTranscriptOf(
  state: RolloutState,
  seat: SeatName,
  query: {
    readonly layout: ProcessRecordsLayout;
    readonly lookup: TranscriptLookup;
    readonly process: SeatProcess;
    /** Whether the layout is still the one the process uses, asked before a session it did not store is recorded. */
    isCurrent(): boolean;
  },
): string | undefined {
  const { layout, lookup, process } = query;
  const known = state.recordedSessions.get(seat);
  const found = state.locator.findTranscriptOfProcess(layout, {
    homeDir: lookup.homeDir,
    workDir: lookup.workDir,
    process: harnessProcessOf(state, query),
  });
  if (found === undefined) {
    if (known !== undefined && isSameProcess(known.process, process)) {
      return known.path;
    }
    // What an earlier process's record named says nothing of this one, running or gone.
    state.recordedSessions.delete(seat);
    return undefined;
  }
  const isNew = found.sessionId !== lookup.sessionId;
  // Answered but not kept: the caller asks once more before it uses the path, and a later look records the session. No
  // answer here would send the caller on to the stored session, which this process's record has already overridden.
  if (isNew && !query.isCurrent()) {
    return found.path;
  }
  const recorded: RecordedSession = {
    process: { pid: process.pid, startedAtMs: process.startedAtMs },
    sessionId: found.sessionId,
    path: found.path,
    stored: lookup.sessionId,
  };
  state.recordedSessions.set(seat, recorded);
  // The comparison with the stored session alone gates the hand-over, on every look: a record that names a session
  // the declaration does not is handed over whenever it is read, so a re-declare that lands after the record first
  // spoke is overridden on the next look, as a re-declare before it is. Once recorded, the stored session is the
  // record's and the comparison stops; while recording is refused the doc lets the next look try again.
  if (isNew) {
    tellRecordedSession(state, seat, recorded);
  }
  return found.path;
}

/**
 * The transcript a seat whose process is gone last ran, when its record named one and the seat's stored session is
 * still the one that record overrode. A seat declared anew since, or one whose stored session was recorded from the
 * record, goes by what is stored; undefined then.
 */
export function transcriptAfterRecord(
  state: RolloutState,
  seat: SeatName,
  stored: { readonly sessionId: string | undefined },
): string | undefined {
  const known = state.recordedSessions.get(seat);
  if (known === undefined || known.stored !== stored.sessionId) {
    return undefined;
  }
  return known.path;
}
