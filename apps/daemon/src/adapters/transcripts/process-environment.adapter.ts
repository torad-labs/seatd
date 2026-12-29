import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type {
  SeatObservedProcess,
  SeatProcessObservation,
} from "#features/seats/seat-process-inspection.port.ts";
import type { OwnedEnvironment, OwnedHarnessEvidence, ProcessOwner } from "./process-observation.types.ts";
import { knownValue, ProcessReadUnavailableError } from "./process-reads.policy.ts";
import { isExpectedFsError } from "./transcript-files.ts";

const MAX_ENVIRONMENT_KEYS = 16;

interface EnvironmentSnapshot {
  readonly pid: number;
  readonly identity: string;
  readonly values: ReadonlyMap<string, string | undefined>;
}

interface EnvironmentObservation {
  /** Whose environment reads are bounded by the host: never a whole environment past its byte bound. */
  readonly facts: ProcessFacts;
  /** A fresh read of the leader and its direct children, the only processes a selection looks at. */
  observeHarness(owner: ProcessOwner): SeatProcessObservation;
}

interface SelectionContext {
  readonly source: EnvironmentObservation;
  readonly observation: SeatProcessObservation;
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
  const leader = observation.processes.find((process) => process.pid === owner.pid);
  if (leader === undefined) {
    throw new ProcessReadUnavailableError("the leader is absent from its process observation");
  }
  const from = (process: SeatObservedProcess): EnvironmentSnapshot => ({
    pid: process.pid,
    identity: process.identity,
    values: knownValue(source.facts.environment(process.pid, keys)),
  });
  const launched = from(leader);
  if (evidence === undefined || (evidence.isCandidate(leader) && evidence.matches(leader, launched.values))) {
    return launched;
  }
  const children = observation.processes.filter((process) => process !== leader);
  const matches = children.flatMap((child): EnvironmentSnapshot[] => {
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
    const keys = options.requested;
    if (keys.length > MAX_ENVIRONMENT_KEYS) {
      throw new ProcessReadUnavailableError("environment request is past its budget of path-template keys");
    }
    const seen = snapshot(source, owner, keys, options.evidence);
    return {
      kind: "resolved",
      values: seen.values,
      isCurrent: (): boolean => {
        try {
          return Bun.deepEquals(seen, snapshot(source, owner, keys, options.evidence));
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
