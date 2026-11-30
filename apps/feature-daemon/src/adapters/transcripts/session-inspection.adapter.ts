import { statSync } from "node:fs";
import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import type { SessionTarget } from "#features/sessions/session-identity.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { harnessProcessOf } from "./harness-record.adapter.ts";
import { processOf } from "./seat-rollout.adapter.ts";
import {
  bindingOf,
  collectSessionCandidates,
  digest,
  fileStillMatches,
  type InspectedSession,
  isExclusive,
  ownerOf,
  type SessionQuery,
} from "./session-candidates.adapter.ts";
import { isExpectedFsError } from "./transcript-files.ts";
import type { ProcessRecordsLayout, SeatProcess, TranscriptLookup } from "./transcript-locator.adapter.ts";
import type { RolloutState } from "./transcript-seats.types.ts";

/** What the process's own record says of the session it runs now, for a layout that keeps a record under each pid. */
type RecordEvidence =
  | { readonly kind: "named"; readonly sessionId: string }
  | { readonly kind: "no-record"; readonly pid: number }
  | { readonly kind: "no-transcript"; readonly pid: number };

function transcriptExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (isExpectedFsError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * The session the seat's own process records now, and its transcript. The record is read from the process itself,
 * never the launch: a forked conversation is resumed under a new id, so the launch's session goes stale while the
 * same process runs. A record naming a session with no transcript under the home answers nothing, and says so.
 */
function recordEvidenceOf(
  state: RolloutState,
  options: {
    readonly layout: ProcessRecordsLayout;
    readonly lookup: TranscriptLookup;
    readonly process: SeatProcess;
  },
): RecordEvidence {
  const { layout, lookup, process } = options;
  const harness = harnessProcessOf(state, { layout, lookup, process });
  const found = state.locator.findTranscriptOfProcess(layout, {
    homeDir: lookup.homeDir,
    workDir: lookup.workDir,
    process: harness,
  });
  if (found === undefined) {
    return { kind: "no-record", pid: harness.pid };
  }
  if (!transcriptExists(found.path)) {
    return { kind: "no-transcript", pid: harness.pid };
  }
  return { kind: "named", sessionId: found.sessionId };
}

function emptyInspection(seat: SeatName): SessionInspection {
  return {
    seat,
    state: "unknown",
    reason: "no observable live session",
    selection: null,
    coverage: "unknown",
    sessionId: null,
    candidates: [],
  };
}

/** The answer when no open transcript was observed: the process's record, or what it looked for and did not find. */
function unobservedInspection(
  inspected: InspectedSession,
  record: RecordEvidence | undefined,
): InspectedSession {
  const { result } = inspected;
  if (record === undefined) {
    return {
      ...inspected,
      result: { ...result, state: "none", reason: "no writable session file was observed" },
    };
  }
  if (record.kind === "named") {
    return {
      ...inspected,
      result: {
        ...result,
        state: "known",
        reason: "the session its process's record names",
        sessionId: record.sessionId,
      },
    };
  }
  if (record.kind === "no-record") {
    return {
      ...inspected,
      result: {
        ...result,
        state: "none",
        reason: `no session record named a session for pid ${record.pid}`,
      },
    };
  }
  return {
    ...inspected,
    result: {
      ...result,
      state: "none",
      reason: `the session the process record names for pid ${record.pid} has no transcript under the home`,
    },
  };
}

function classifyInspection(
  state: RolloutState,
  seat: SeatName,
  options: {
    readonly inspected: InspectedSession;
    readonly isFresh: boolean;
    readonly record: RecordEvidence | undefined;
  },
): InspectedSession {
  const { inspected, isFresh, record } = options;
  const { owner, files, result } = inspected;
  if (owner === undefined) {
    return inspected;
  }
  const binding = bindingOf(state, { seat, owner });
  if (binding !== undefined) {
    const bound = { path: binding.path, device: BigInt(binding.device), inode: BigInt(binding.inode) };
    if (!(fileStillMatches(bound) && isExclusive(state, { seat, file: bound, isFresh }))) {
      return {
        ...inspected,
        result: { ...result, reason: "the bound file changed or another seat may own it" },
      };
    }
    return {
      ...inspected,
      result: {
        ...result,
        state: "bound",
        reason: "explicit live session binding",
        sessionId: binding.sessionId,
      },
    };
  }
  if (files.length === 0) {
    return unobservedInspection(inspected, record);
  }
  if (files.length > 1) {
    return {
      ...inspected,
      result: { ...result, state: "ambiguous", reason: "several writable session files belong to this seat" },
    };
  }
  const [first] = files;
  if (first === undefined || !isExclusive(state, { seat, file: first, isFresh })) {
    return { ...inspected, result: { ...result, reason: "another seat may own this session file" } };
  }
  return {
    ...inspected,
    result: {
      ...result,
      state: "known",
      reason: "exclusive writable session file",
      sessionId: first.sessionId,
    },
  };
}

function inspectOwnedSession(
  state: RolloutState,
  seat: SeatName,
  options: { readonly query: SessionQuery; readonly isFresh: boolean },
): InspectedSession {
  const { query, isFresh } = options;
  const empty = emptyInspection(seat);
  const process = processOf(state.deps, seat);
  if (process === undefined) {
    return { result: empty, owner: undefined, files: [] };
  }
  const observer = state.deps.processObserver;
  const observation = observer.observe(process, { isFresh });
  if (observation.kind === "unknown") {
    return { result: { ...empty, reason: observation.reason }, owner: undefined, files: [] };
  }
  const root = observation.processes.find((entry) => entry.pid === process.pid);
  const writers = observer.writers(process, { isFresh });
  if (root === undefined || writers.kind === "unknown") {
    return {
      result: { ...empty, reason: "descriptor scan is incomplete", coverage: observation.coverage },
      owner: undefined,
      files: [],
    };
  }
  const candidates = collectSessionCandidates(state, { files: writers.files, query });
  const owner = ownerOf(process, { root: root.identity, scope: observation.scopeIdentity });
  const binding = bindingOf(state, { seat, owner });
  const selection = digest([
    owner,
    candidates.map((file) => [file.sessionId, file.path, String(file.device), String(file.inode)]),
    binding,
  ]);
  const result: SessionInspection = {
    ...empty,
    coverage: observation.coverage,
    selection,
    candidates: candidates.map(({ sessionId, path }) => ({ sessionId, path })),
  };
  // Open writable files prove writing and answer first, and a binding answers next; with neither, a layout that keeps
  // a record under each pid answers from the process's own record instead.
  let record: RecordEvidence | undefined;
  if (candidates.length === 0 && binding === undefined && query.layout.format === "processRecords") {
    record = recordEvidenceOf(state, { layout: query.layout, lookup: query.lookup, process });
  }
  const classified = classifyInspection(state, seat, {
    inspected: { result, owner, files: candidates },
    isFresh,
    record,
  });
  if (!observer.revalidate(process, observation) || query.isCurrent?.() === false) {
    return {
      result: {
        ...result,
        selection: null,
        reason: "ownership or transcript root changed during session inspection",
      },
      owner: undefined,
      files: [],
    };
  }
  return classified;
}

/** Preserve an unresolved explicit binding instead of turning it into unbound discovery. */
export function inspectSessionTarget(
  state: RolloutState,
  seat: SeatName,
  options: { readonly query: SessionQuery | undefined },
): SessionTarget {
  const inspected = inspectSession(state, seat, options);
  const stored = state.deps.sessionBindings?.get(seat);
  const { result } = inspected;
  if (
    stored !== undefined &&
    (inspected.owner === undefined || stored.owner === inspected.owner) &&
    result.state !== "bound"
  ) {
    return { kind: "blocked", reason: result.reason };
  }
  if (result.state === "known" || result.state === "bound") {
    if (result.sessionId === null || result.selection === null) {
      return { kind: "blocked", reason: "the selected live session has no stable identity" };
    }
    return { kind: "selected", sessionId: result.sessionId, selection: result.selection };
  }
  return { kind: "unbound" };
}

/** Fresh bounded descriptors for operator inspection; ordinary locate uses its independent cache. */
export function inspectSession(
  state: RolloutState,
  seat: SeatName,
  options: { readonly query: SessionQuery | undefined; readonly isFresh?: boolean },
): InspectedSession {
  const empty = emptyInspection(seat);
  try {
    if (options.query === undefined) {
      return { result: empty, owner: undefined, files: [] };
    }
    return inspectOwnedSession(state, seat, { query: options.query, isFresh: options.isFresh !== false });
  } catch (error) {
    let reason = "session inspection is unavailable";
    if (error instanceof Error) {
      reason = error.message;
    }
    return { result: { ...empty, reason }, owner: undefined, files: [] };
  }
}
