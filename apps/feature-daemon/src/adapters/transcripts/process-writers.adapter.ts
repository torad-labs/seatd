import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type {
  ProcessObservation,
  ProcessObserver,
  ProcessOwner,
  ProcessWriters,
  WritableFile,
} from "./process-observation.types.ts";
import { knownValue, ProcessReadUnavailableError } from "./process-reads.policy.ts";
import { isExpectedFsError } from "./transcript-files.ts";

/** The work budget of the whole leader and descendant scan: every descriptor of every table counts, once for the threads that share it. */
const MAX_DESCRIPTORS = 4096;
const DESCRIPTOR_CACHE_MS = 200;
const MAX_CACHED_OWNERS = 256;

interface CachedWriters {
  readonly at: number;
  readonly topology: ProcessObservation;
  readonly answer: ProcessWriters;
}

function ownerOf(owner: number | ProcessOwner): ProcessOwner {
  if (typeof owner === "number") {
    return { pid: owner };
  }
  return owner;
}

function rememberFile(files: Map<string, WritableFile>, file: WritableFile): void {
  const identifier = `${file.device}:${file.inode}\0${file.path}`;
  const existing = files.get(identifier);
  if (existing === undefined) {
    files.set(identifier, file);
    return;
  }
  files.set(identifier, {
    ...existing,
    pids: [...new Set([...(existing.pids ?? []), ...(file.pids ?? [])])],
  });
}

/** The writable regular files of every process, merged by file, within one budget for all their descriptors. */
function filesOfProcesses(
  facts: ProcessFacts,
  processes: readonly { readonly pid: number }[],
): readonly WritableFile[] {
  const files = new Map<string, WritableFile>();
  let descriptors = 0;
  for (const process of processes) {
    const table = knownValue(facts.openFiles(process.pid, MAX_DESCRIPTORS - descriptors));
    descriptors += table.descriptors;
    for (const file of table.files) {
      if (file.isWritable) {
        rememberFile(files, { path: file.path, device: file.device, inode: file.inode, pids: [process.pid] });
      }
    }
  }
  return [...files.values()];
}

function readProcessWriters(
  deps: {
    readonly facts: ProcessFacts;
    readonly observer: Pick<ProcessObserver, "observe" | "revalidate">;
    readonly cache: Map<string, CachedWriters>;
  },
  owner: number | ProcessOwner,
  isFresh: boolean,
): ProcessWriters {
  const { facts, observer, cache } = deps;
  const requested = ownerOf(owner);
  const key = `${requested.pid}:${requested.startedAtMs ?? ""}:${requested.scope ?? ""}`;
  const cached = cache.get(key);
  if (
    !isFresh &&
    cached !== undefined &&
    Date.now() - cached.at < DESCRIPTOR_CACHE_MS &&
    observer.revalidate(requested, cached.topology)
  ) {
    return cached.answer;
  }
  const topology = observer.observe(requested, { isFresh: true });
  if (topology.kind === "unknown") {
    return { kind: "unknown" };
  }
  const files = filesOfProcesses(facts, topology.processes);
  if (!observer.revalidate(requested, topology)) {
    return { kind: "unknown" };
  }
  const answer: ProcessWriters = { kind: "complete", coverage: topology.coverage, files };
  if (cache.size >= MAX_CACHED_OWNERS) {
    cache.clear();
  }
  cache.set(key, { at: Date.now(), topology, answer });
  return answer;
}

/**
 * A bounded snapshot of writable regular-file descriptors for the leader and all observed descendants, read through
 * the observer's own topology and revalidated after. A missing or unreadable process, changed topology or exhausted
 * budget is unknown, never proof of an empty writer set.
 */
export function createProcessWriters(deps: {
  readonly facts: ProcessFacts;
  readonly observer: Pick<ProcessObserver, "observe" | "revalidate">;
}): (owner: number | ProcessOwner, options?: { readonly isFresh?: boolean }) => ProcessWriters {
  const cache = new Map<string, CachedWriters>();
  return (owner: number | ProcessOwner, options: { readonly isFresh?: boolean } = {}): ProcessWriters => {
    try {
      return readProcessWriters({ ...deps, cache }, owner, options.isFresh === true);
    } catch (error) {
      if (error instanceof ProcessReadUnavailableError || isExpectedFsError(error)) {
        return { kind: "unknown" };
      }
      throw error;
    }
  };
}
