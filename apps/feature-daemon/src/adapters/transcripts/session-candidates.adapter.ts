import { statSync } from "node:fs";
import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { SessionBinding } from "#features/sessions/session-binding.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { NamedFile, WritableFile } from "./process-observation.types.ts";
import { namedFiles } from "./process-reads.policy.ts";
import { runtimeSharingOf } from "./process-rollout.adapter.ts";
import { sessionRootsOf, sessionsRootOf } from "./rollout-days.ts";
import { isExpectedFsError, resolveFolder } from "./transcript-files.ts";
import type { SeatProcess, TranscriptLookup } from "./transcript-locator.adapter.ts";
import type { RolloutState } from "./transcript-seats.types.ts";

const DAY_ROLLOUT = /\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/u;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const MAX_CANDIDATES = 64;

interface SessionQuery {
  readonly layout: TranscriptLayout;
  readonly lookup: TranscriptLookup;
  /** A runtime path-template root must still describe the same owned harness process. */
  isCurrent?(): boolean;
}
interface CandidateFile extends NamedFile {
  readonly sessionId: string;
}
interface InspectedSession {
  readonly result: SessionInspection;
  readonly owner: string | undefined;
  readonly files: readonly CandidateFile[];
}

function digest(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

function fileStillMatches(file: NamedFile): boolean {
  try {
    const current = statSync(file.path, { bigint: true });
    return current.isFile() && current.dev === file.device && current.ino === file.inode;
  } catch (error) {
    if (isExpectedFsError(error)) {
      return false;
    }
    throw error;
  }
}

function candidateOf(state: RolloutState, file: NamedFile, query: SessionQuery): CandidateFile | undefined {
  const { layout, lookup } = query;
  let sessionId: string | undefined;
  if (layout.format === "dayFolders") {
    const roots = sessionRootsOf(lookup.homeDir, layout).map(resolveFolder);
    if (!(DAY_ROLLOUT.test(file.path) && roots.includes(resolveFolder(sessionsRootOf(file.path))))) {
      return undefined;
    }
    sessionId = state.locator.rolloutSessionIdOf(file.path);
  } else if (layout.format === "sessionFiles") {
    sessionId = state.locator.sessionIdOfSessionFile(layout, {
      homeDir: lookup.homeDir,
      workDir: lookup.workDir,
      filePath: file.path,
    });
  } else {
    const name = file.path.slice(file.path.lastIndexOf("/") + 1);
    if (!name.endsWith(".jsonl")) {
      return undefined;
    }
    sessionId = name.slice(0, -".jsonl".length);
    const pinned = state.locator.findPinnedTranscript(layout, { ...lookup, sessionId });
    if (pinned === undefined || resolveFolder(pinned) !== resolveFolder(file.path)) {
      return undefined;
    }
  }
  if (sessionId === undefined || !SESSION_ID.test(sessionId) || !fileStillMatches(file)) {
    return undefined;
  }
  return { ...file, sessionId };
}

function collectSessionCandidates(
  state: RolloutState,
  options: { readonly files: readonly WritableFile[]; readonly query: SessionQuery },
): CandidateFile[] {
  const files = new Map<string, CandidateFile>();
  for (const file of namedFiles(options.files)) {
    const candidate = candidateOf(state, file, options.query);
    if (candidate !== undefined) {
      files.set(`${candidate.device}:${candidate.inode}`, candidate);
    }
    if (files.size > MAX_CANDIDATES) {
      throw new Error("session candidate budget exceeded");
    }
  }
  return [...files.values()].sort((left, right) => left.sessionId.localeCompare(right.sessionId));
}

function bindingOf(
  state: RolloutState,
  query: { readonly seat: SeatName; readonly owner: string },
): SessionBinding | undefined {
  const binding = state.deps.sessionBindings?.get(query.seat);
  if (binding?.owner === query.owner) {
    return binding;
  }
  return undefined;
}

function ownerOf(
  process: SeatProcess,
  identity: { readonly root: string; readonly scope: string | undefined },
): string {
  return digest([
    process.pid,
    process.startedAtMs,
    process.episode,
    process.scope,
    identity.root,
    identity.scope,
  ]);
}

function hasBoundContender(state: RolloutState, seat: SeatName, candidate: NamedFile): boolean {
  const contenders = (state.deps.listSeatProcesses?.() ?? []).filter(
    (known) => known.seat !== seat && known.isRunning,
  );
  return contenders.some((known) => {
    const binding = state.deps.sessionBindings?.get(known.seat);
    if (
      binding === undefined ||
      binding.device !== String(candidate.device) ||
      binding.inode !== String(candidate.inode)
    ) {
      return false;
    }
    const observation = state.deps.processObserver.observe(known.process);
    if (observation.kind === "unknown") {
      return true;
    }
    const root = observation.processes.find((entry) => entry.pid === known.process.pid);
    return (
      root === undefined ||
      ownerOf(known.process, { root: root.identity, scope: observation.scopeIdentity }) === binding.owner
    );
  });
}

function isExclusive(
  state: RolloutState,
  query: { readonly seat: SeatName; readonly file: NamedFile; readonly isFresh?: boolean },
): boolean {
  return (
    runtimeSharingOf(state.deps, query.seat, {
      path: query.file.path,
      identity: query.file,
      isFresh: query.isFresh !== false,
    }) === "exclusive" && !hasBoundContender(state, query.seat, query.file)
  );
}

export type { CandidateFile, InspectedSession, SessionQuery };
export { bindingOf, collectSessionCandidates, digest, fileStillMatches, isExclusive, ownerOf };
