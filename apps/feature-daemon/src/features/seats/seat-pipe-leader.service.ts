import type { ContainmentMembership, Membership } from "@seatd/host/containment-membership.port";
import type { Logger } from "#kernel/logger.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatSignal } from "./seat.types.ts";
import type { PidControl, PidIdentity, TreeStop } from "./seat-pipe.port.ts";
import type { ScopeStopOutcome, SparedProcesses } from "./seat-scopes.port.ts";

/*
 * Leader observation and signalling for pipe seats (`seat-pipe-process.service.ts`): binds a pid to its process
 * start, checks whether that process still runs, wherever it runs, and signals or stops only that exact process.
 */

interface PipeLeader {
  readonly seat: SeatName;
  readonly pid: number;
  readonly scope: ScopeName | undefined;
  /** The start an earlier daemon stored for it, which names it where the host names no process of another user. */
  readonly leaderStart?: string | undefined;
}

interface LeaderObservationDeps {
  readonly logger: Logger;
  readonly pids: (PidControl & TreeStop) | undefined;
}

interface LeaderWatch {
  readonly leader: PipeLeader;
  readonly identity: Promise<PidIdentity | undefined> | undefined;
  /** Whether a look found the leader running, as the process it was. */
  isFound: boolean;
  /** Whether this watch has logged that the host could not say whether the leader still runs. */
  isUnknownLogged: boolean;
}

/** A seat's process as its caller or a stored episode names it: its pid, and the scope it was started in. */
interface NamedLeader {
  readonly pid: number;
  readonly scope: ScopeName | undefined;
  /** The start the store has for the seat's process of this pid and scope; undefined where it has none. */
  readonly leaderStart?: string | undefined;
}

/**
 * What the host's placement of a named process says of whether it is the seat's: one in the scope it names is, and one
 * the host cannot place is taken for it. One still entering the scope is not in it yet. One outside is the seat's only
 * where it still has the start the store has for the seat's.
 */
const NAMES_LEADER: Readonly<Record<Membership, boolean | "byStart">> = {
  inside: true,
  unknown: true,
  entering: false,
  outside: "byStart",
};

function identityOf(
  pids: PidControl | undefined,
  { pid, leaderStart }: PipeLeader,
): Promise<PidIdentity | undefined> | undefined {
  if (pids === undefined) {
    return undefined;
  }
  return pids.startOf(pid).then((start = leaderStart) => {
    if (start === undefined) {
      return;
    }
    return { pid, start };
  });
}

/**
 * Whether the leader is still the process it was: kept while it is, and while the host will not say, which is never
 * read as its end (logged once a watch). A leader whose start could not be read is asked of by its pid alone, and is
 * ended only once no process has the pid. Where it runs is never its end: a program may move to another scope, as
 * `systemd-run --user --scope` moves the program it becomes.
 */
async function isStillRunning(deps: LeaderObservationDeps, watch: LeaderWatch): Promise<boolean> {
  const { pids } = deps;
  if (pids === undefined || watch.identity === undefined) {
    return true;
  }
  const known = await watch.identity;
  const presence = await pids.presenceOf(known ?? { pid: watch.leader.pid });
  if (presence !== "unknown") {
    return presence === "alive";
  }
  if (!watch.isUnknownLogged) {
    watch.isUnknownLogged = true;
    deps.logger.warn("a pipe seat's leader is kept: the host cannot say whether it is still running", {
      seat: watch.leader.seat,
      pid: watch.leader.pid,
    });
  }
  return true;
}

/** Whether the process named runs as the seat's: in the scope it was started in, or moved out of it since. */
async function isLeaderThere(
  deps: { readonly membership: ContainmentMembership; readonly pids: PidControl | undefined },
  named: NamedLeader,
): Promise<boolean> {
  const { pid, scope, leaderStart: start } = named;
  if (scope === undefined) {
    return deps.pids === undefined || (await deps.pids.startOf(pid)) !== undefined;
  }
  const answer = NAMES_LEADER[deps.membership.membership({ id: scope, leader: pid }, pid)];
  if (answer === "byStart") {
    return start !== undefined && (await deps.pids?.presenceOf({ pid, start })) === "alive";
  }
  return answer;
}

/** One look for the leader. */
async function isLeaderRunning(deps: LeaderObservationDeps, watch: LeaderWatch): Promise<boolean> {
  watch.isFound = await isStillRunning(deps, watch);
  return watch.isFound;
}

function signalLeader(deps: LeaderObservationDeps, watch: LeaderWatch, signal: SeatSignal): void {
  const { pids, logger } = deps;
  if (pids === undefined || watch.identity === undefined) {
    return;
  }
  void watch.identity
    .then((identity) => {
      if (identity !== undefined) {
        return pids.signal(identity, signal);
      }
    })
    .catch((signalError: unknown) => {
      logger.warn("a pipe seat's leader could not be signalled", {
        seat: watch.leader.seat,
        signal,
        error: String(signalError),
      });
    });
}

/**
 * Ends the leader and what it started, wherever they run, but the spared. One whose start was never read is sent
 * nothing, since its pid may be another process's by now. A stop that found nothing to end has failed while the leader
 * is not proven ended: a process table may leave out a process that runs, as Linux's does one whose first thread has
 * exited, and one of another user where it is mounted to hide those.
 */
async function stopLeader(
  deps: LeaderObservationDeps,
  watch: LeaderWatch,
  spared: SparedProcesses,
): Promise<ScopeStopOutcome> {
  const { pids } = deps;
  if (pids === undefined) {
    return "failed";
  }
  const identity = await watch.identity;
  let outcome: ScopeStopOutcome = "gone";
  if (identity !== undefined) {
    outcome = await pids.stopTree(identity, spared);
  }
  if (outcome === "gone" && (await pids.presenceOf(identity ?? { pid: watch.leader.pid })) !== "gone") {
    return "failed";
  }
  return outcome;
}

/** A watch of the process the leader's pid names now. */
function watchOf(deps: Pick<LeaderObservationDeps, "pids">, leader: PipeLeader): LeaderWatch {
  return { leader, identity: identityOf(deps.pids, leader), isFound: false, isUnknownLogged: false };
}

/** A new watch of the very process `watch` is of, whose pid may be another process's by now. */
function watchAgain(watch: LeaderWatch): LeaderWatch {
  return { ...watch, isFound: false, isUnknownLogged: false };
}

export type { LeaderObservationDeps, LeaderWatch, NamedLeader, PipeLeader };
export { isLeaderRunning, isLeaderThere, signalLeader, stopLeader, watchAgain, watchOf };
