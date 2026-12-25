import { statSync } from "node:fs";
import type { SeatName } from "#kernel/seat-name.ts";
import type { FileIdentity, NamedFile } from "./process-observation.types.ts";
import { namedFiles } from "./process-reads.policy.ts";
import { sessionRootsOf, sessionsRootOf } from "./rollout-days.ts";
import { isExpectedFsError, resolveFolder } from "./transcript-files.ts";
import type { DayFoldersLayout, SeatProcess } from "./transcript-locator.adapter.ts";
import type { RolloutState, TranscriptAdapterDeps } from "./transcript-seats.types.ts";

const DAY_ROLLOUT = /\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/u;

type RuntimeRollout =
  | { readonly kind: "none" }
  | { readonly kind: "unknown" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "known"; readonly file: NamedFile; readonly sessionId: string };

type RuntimeSharing = "exclusive" | "shared" | "unknown" | "unavailable";

function identityOf(path: string): FileIdentity | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    if (stat.isFile()) {
      return { device: stat.dev, inode: stat.ino };
    }
    return undefined;
  } catch (error) {
    if (isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}

function isSameFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.device === right.device && left.inode === right.inode;
}

/** Positive discovery retains profile/path filters; write ownership itself comes from descriptors. */
function runtimeRolloutOf(
  state: RolloutState,
  query: { readonly layout: DayFoldersLayout; readonly homeDir: string; readonly process: SeatProcess },
): RuntimeRollout {
  const scan = state.deps.processObserver.writers(query.process);
  if (scan.kind === "unknown") {
    return { kind: "unknown" };
  }
  const roots = new Set(sessionRootsOf(query.homeDir, query.layout).map(resolveFolder));
  const candidates = namedFiles(scan.files).filter(
    (opened) => DAY_ROLLOUT.test(opened.path) && roots.has(resolveFolder(sessionsRootOf(opened.path))),
  );
  if (candidates.length === 0) {
    return { kind: "none" };
  }
  const [file] = candidates;
  if (candidates.length !== 1 || file === undefined) {
    return { kind: "ambiguous" };
  }
  const sessionId = state.locator.rolloutSessionIdOf(file.path);
  const identity = identityOf(file.path);
  if (identity === undefined || !isSameFile(identity, file)) {
    return { kind: "unknown" };
  }
  if (sessionId === undefined) {
    return { kind: "ambiguous" };
  }
  return { kind: "known", file, sessionId };
}

/** One competing seat's scan: `tree` when it was complete, held nothing of the file, and reached only a tree. */
function sharingOfProcess(
  process: SeatProcess,
  identity: FileIdentity,
  options: { readonly deps: TranscriptAdapterDeps; readonly isFresh?: boolean },
): Exclude<RuntimeSharing, "unavailable"> | "tree" {
  const scan = options.deps.processObserver.writers(process, {
    isFresh: options.isFresh === true,
  });
  if (scan.kind === "unknown") {
    return "unknown";
  }
  if (scan.files.some((file) => isSameFile(file, identity))) {
    return "shared";
  }
  if (scan.coverage !== "scope") {
    return "tree";
  }
  return "exclusive";
}

/**
 * Whether the seats whose scans reached only a tree are excluded too: on a host where a process can leave its seat,
 * by the descriptors of every process that carries one of their placements outside their trees. A seat with no scope
 * has no placement to find its strays by, and an observer that cannot read strays excludes none.
 */
function sharingOfStrays(
  deps: TranscriptAdapterDeps,
  request: {
    readonly owners: readonly SeatProcess[];
    readonly identity: FileIdentity;
    readonly isFresh?: boolean;
  },
): Exclude<RuntimeSharing, "unavailable"> {
  if (request.owners.length === 0) {
    return "exclusive";
  }
  const strays = deps.processObserver.strayWriters?.(request.owners, { isFresh: request.isFresh === true });
  if (strays === undefined || strays.kind === "unknown") {
    return "unknown";
  }
  if (strays.files.some((file) => isSameFile(file, request.identity))) {
    return "shared";
  }
  return "exclusive";
}

/**
 * Only complete competing descriptor scans exclude competing writers, and path spelling never excludes one. A scan is
 * complete over a unique scope the host keeps, or, where a process can leave its seat, over the seat's tree together
 * with every process the seat's placement names outside it (26-session-identity.md).
 */
function runtimeSharingOf(
  deps: TranscriptAdapterDeps,
  seat: SeatName,
  target: { readonly path: string; readonly identity?: FileIdentity; readonly isFresh?: boolean },
): RuntimeSharing {
  try {
    const others = (deps.listSeatProcesses?.() ?? []).filter(
      (other) => other.seat !== seat && other.isRunning,
    );
    const identity = identityOf(target.path);
    if (identity === undefined || (target.identity !== undefined && !isSameFile(identity, target.identity))) {
      return "unknown";
    }
    let sharing: RuntimeSharing = "exclusive";
    const trees: SeatProcess[] = [];
    for (const other of others) {
      const theirs = sharingOfProcess(other.process, identity, { deps, isFresh: target.isFresh === true });
      if (theirs === "shared") {
        return "shared";
      }
      if (theirs === "unknown") {
        sharing = "unknown";
      }
      if (theirs === "tree") {
        trees.push(other.process);
      }
    }
    const strays = sharingOfStrays(deps, { owners: trees, identity, isFresh: target.isFresh === true });
    if (strays !== "exclusive") {
      return strays;
    }
    return sharing;
  } catch (error) {
    deps.logger?.warn("runtime rollout sharing check failed", { seat, path: target.path, error });
    return "unavailable";
  }
}

export { runtimeRolloutOf, runtimeSharingOf };
