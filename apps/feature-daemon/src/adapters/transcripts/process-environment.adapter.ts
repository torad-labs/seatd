import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type {
  ObservedProcess,
  OwnedEnvironment,
  OwnedHarnessEvidence,
  ProcessObservation,
  ProcessOwner,
} from "./process-observation.types.ts";
import { knownValue, ProcessReadUnavailableError } from "./process-reads.policy.ts";
import { isExpectedFsError } from "./transcript-files.ts";

const MAX_ENVIRONMENT_KEYS = 16;
const ENVIRONMENT_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;

interface EnvironmentSnapshot {
  readonly pid: number;
  readonly identity: string;
  readonly values: ReadonlyMap<string, string | undefined>;
}

interface EnvironmentObservation {
  /** Whose environment reads are bounded by the host: never a whole environment past its byte bound. */
  readonly facts: ProcessFacts;
  /** A fresh read of the leader and its direct children, the only processes a selection looks at. */
  observeHarness(owner: ProcessOwner): ProcessObservation;
}

function environmentKeys(keys: readonly string[]): readonly string[] {
  const unique = [...new Set(keys)];
  if (unique.length > MAX_ENVIRONMENT_KEYS || unique.some((key) => !ENVIRONMENT_KEY.test(key))) {
    throw new ProcessReadUnavailableError("environment request is outside its bounded path-template keys");
  }
  return unique;
}

function readEnvironment(
  facts: ProcessFacts,
  process: ObservedProcess,
  keys: readonly string[],
): ReadonlyMap<string, string | undefined> {
  return knownValue(facts.environment(process.pid, keys));
}

interface SelectionContext {
  readonly source: EnvironmentObservation;
  readonly observation: ProcessObservation;
  readonly owner: ProcessOwner;
  readonly keys: readonly string[];
  readonly evidence: OwnedHarnessEvidence | undefined;
}

/**
 * A launch names the harness directly. A wrapper can replace that root only when one direct child has
 * profile transcript evidence of its own; child count alone says nothing about ordinary tool shells, and neither
 * does a child whose environment, the one place its process record could be found from, the host does not show.
 */
function selectedProcess(context: SelectionContext): EnvironmentSnapshot {
  const { source, observation, owner, keys, evidence } = context;
  if (observation.kind === "unknown") {
    throw new ProcessReadUnavailableError(observation.reason);
  }
  const processes = new Map(observation.processes.map((process) => [process.pid, process]));
  const leader = processes.get(owner.pid);
  if (leader === undefined) {
    throw new ProcessReadUnavailableError("the leader is absent from its process observation");
  }
  const from = (process: ObservedProcess): EnvironmentSnapshot => ({
    pid: process.pid,
    identity: process.identity,
    values: readEnvironment(source.facts, process, keys),
  });
  const launched = from(leader);
  if (evidence === undefined || (evidence.isCandidate(leader) && evidence.matches(leader, launched.values))) {
    return launched;
  }
  const matches = leader.children.flatMap((pid): EnvironmentSnapshot[] => {
    const child = processes.get(pid);
    if (child === undefined) {
      throw new ProcessReadUnavailableError("the harness descendant is outside the owned observation");
    }
    if (!evidence.isCandidate(child)) {
      return [];
    }
    const read = source.facts.environment(child.pid, keys);
    if (read.kind === "unreadable" && evidence.isFoundThroughEnvironment === true) {
      return [];
    }
    const values = knownValue(read);
    if (evidence.matches(child, values)) {
      return [{ pid: child.pid, identity: child.identity, values }];
    }
    return [];
  });
  if (matches.length > 1) {
    throw new ProcessReadUnavailableError("several direct harness descendants have transcript evidence");
  }
  if (evidence.isInconclusive?.() === true) {
    throw new ProcessReadUnavailableError("transcript descriptor evidence is unavailable");
  }
  return matches[0] ?? launched;
}

function sameEnvironment(
  before: ReadonlyMap<string, string | undefined>,
  after: ReadonlyMap<string, string | undefined>,
): boolean {
  return (
    before.size === after.size &&
    [...before].every(([key, value]) => after.has(key) && after.get(key) === value)
  );
}

function sameSnapshot(before: EnvironmentSnapshot, after: EnvironmentSnapshot): boolean {
  return (
    before.pid === after.pid &&
    before.identity === after.identity &&
    sameEnvironment(before.values, after.values)
  );
}

function snapshot(
  source: EnvironmentObservation,
  owner: ProcessOwner,
  keys: readonly string[],
  evidenceOf: (() => OwnedHarnessEvidence) | undefined,
): EnvironmentSnapshot {
  return selectedProcess({
    source,
    observation: source.observeHarness(owner),
    owner,
    keys,
    evidence: evidenceOf?.(),
  });
}

/**
 * Reads only profile-referenced variables from the launch, or a uniquely evidenced direct harness child. One look: the
 * process may have changed while it was read, so a caller asks `isCurrent`, which looks again, before it uses or records
 * what the answer led to.
 */
export function resolveOwnedEnvironment(
  source: EnvironmentObservation,
  owner: ProcessOwner,
  options: {
    readonly requested: readonly string[];
    readonly evidence?: (() => OwnedHarnessEvidence) | undefined;
  },
): OwnedEnvironment {
  try {
    const keys = environmentKeys(options.requested);
    const seen = snapshot(source, owner, keys, options.evidence);
    return {
      kind: "resolved",
      values: seen.values,
      isCurrent: (): boolean => {
        try {
          return sameSnapshot(seen, snapshot(source, owner, keys, options.evidence));
        } catch (error) {
          if (error instanceof ProcessReadUnavailableError || isExpectedFsError(error)) {
            return false;
          }
          throw error;
        }
      },
    };
  } catch (error) {
    if (error instanceof ProcessReadUnavailableError || isExpectedFsError(error)) {
      return { kind: "unavailable" };
    }
    throw error;
  }
}
