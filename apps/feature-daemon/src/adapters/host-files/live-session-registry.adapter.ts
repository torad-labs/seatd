import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { isRecordedStart, type ProcessStart, type StartForm } from "@seatd/host/process-start";
import type {
  LiveSessionHolder,
  LiveSessionRegistry,
} from "#features/declarations/live-session-registry.port.ts";
import type { SessionRegistryLayout } from "#features/harnesses/harness.types.ts";
import { readBoundedJsonRecord } from "./bounded-record.ts";

const PID_RECORD = /^(?<pid>[1-9][0-9]*)\.json$/u;
const MAX_RECORD_BYTES = 65_536;
/** The errors a registry record's read takes as no record; the registry's own catch below takes the rest it expects. */
const EXPECTED_RECORD_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ELOOP",
  "ENOTDIR",
  "EISDIR",
  "EACCES",
  "EPERM",
  "ENXIO",
  "ENAMETOOLONG",
]);
const EXPECTED_REGISTRY_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
  "ESRCH",
  "ENAMETOOLONG",
]);

function isExpectedRegistryError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    EXPECTED_REGISTRY_CODES.has(error.code)
  );
}

function isExpectedRecordError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    EXPECTED_RECORD_CODES.has(error.code)
  );
}

/** Resolves a profile root under the daemon's home. Environment templates are refused in profile parsing. */
function rootPathOf(root: string, homeDir: string): string {
  if (root === "~") {
    return homeDir;
  }
  if (root.startsWith("~/")) {
    return `${homeDir}/${root.slice(2)}`;
  }
  if (root.startsWith("/")) {
    return root;
  }
  return `${homeDir}/${root}`;
}

/** All process-record files beneath every root a profile names, in a stable order. */
function recordsUnder(layout: SessionRegistryLayout, homeDir: string): string[] {
  const records = new Set<string>();
  for (const root of layout.roots) {
    const absolute = rootPathOf(root, homeDir);
    let relative = absolute;
    if (absolute.startsWith("/")) {
      relative = absolute.slice(1);
    }
    const pattern = `${relative}/*.json`;
    try {
      for (const matched of new Bun.Glob(pattern).scanSync({ cwd: "/", onlyFiles: true })) {
        records.add(`/${matched}`);
      }
    } catch (error) {
      if (!isExpectedRegistryError(error)) {
        throw error;
      }
      // A missing or unreadable registry root has no holder to report.
    }
  }
  return [...records].sort((left, right) => left.localeCompare(right));
}

/** The start identity of a live, non-zombie process, undefined once its pid has gone or cannot be read. */
function liveProcessStartOf(facts: ProcessFacts, pid: number): ProcessStart | undefined {
  const read = facts.fact(pid);
  if (read.kind !== "known") {
    return undefined;
  }
  return read.value.start;
}

/** Whether a record's start names this life of its pid, in a form the profile says the harness writes it in. */
function isThisLife(
  recorded: unknown,
  request: {
    readonly start: ProcessStart;
    readonly options: { readonly registry: SessionRegistryLayout; readonly facts: ProcessFacts };
  },
): boolean {
  const { facts, registry } = request.options;
  return isRecordedStart(recorded, {
    start: request.start,
    forms: registry.procStartForms,
    startAs: (written: ProcessStart, form: StartForm): string | undefined => facts.startAs(written, form),
  });
}

/** The live record PID, after its configured session and optional process identities all agree. */
function matchingRecord(
  path: string,
  options: {
    readonly sessionId: string;
    readonly registry: SessionRegistryLayout;
    readonly facts: ProcessFacts;
  },
): number | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const pid = Number(PID_RECORD.exec(name)?.groups?.pid);
  if (!Number.isSafeInteger(pid)) {
    return undefined;
  }
  try {
    const record = readBoundedJsonRecord(path, MAX_RECORD_BYTES, {
      isExpectedFsError: isExpectedRecordError,
    });
    if (record === undefined || record[options.registry.sessionIdField] !== options.sessionId) {
      return undefined;
    }
    const start = liveProcessStartOf(options.facts, pid);
    if (start === undefined) {
      return undefined;
    }
    const { pidField, procStartField } = options.registry;
    if (pidField !== undefined && record[pidField] !== pid) {
      return undefined;
    }
    if (procStartField !== undefined && !isThisLife(record[procStartField], { start, options })) {
      return undefined;
    }
    return pid;
  } catch (error) {
    if (isExpectedRegistryError(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Reads every configured session-registry root each time it is asked. The catalog is live, so a profile
 * reload changes the next resume without a daemon restart. A stale record cannot hold a conversation:
 * its PID must still be live, and configured process identities must still agree with the host's, its start in a
 * form the profile says the harness records it in (`procStartForms`).
 */
export function createLiveSessionRegistry(deps: {
  readonly homeDir: string;
  /** The live session registry a provider's profile names, read from the live catalog at each ask. */
  registryOf(provider: string): SessionRegistryLayout | undefined;
  readonly facts: ProcessFacts;
}): LiveSessionRegistry {
  return {
    holderOf: (provider: string, sessionId: string): LiveSessionHolder | undefined => {
      const registry = deps.registryOf(provider);
      if (registry === undefined) {
        return undefined;
      }
      for (const path of recordsUnder(registry, deps.homeDir)) {
        const pid = matchingRecord(path, { sessionId, registry, facts: deps.facts });
        if (pid !== undefined) {
          return { pid };
        }
      }
    },
  };
}
