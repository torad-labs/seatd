import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatSignal } from "./seat.types.ts";
import { countsAsInScope } from "./seat-membership.service.ts";
import type { PidControl, PidIdentity } from "./seat-pipe.port.ts";

/*
 * Leader observation and signalling for pipe seats (`seat-pipe-process.service.ts`): binds a pid to its process
 * start, checks whether it still runs in its containment, and forwards signals only to that exact process identity.
 */

interface PipeLeader {
  readonly seat: SeatName;
  readonly pid: number;
  readonly scope: ScopeName | undefined;
  readonly isSeenInScope: boolean;
}

interface LeaderObservationDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly membership: ContainmentMembership;
  readonly pids: PidControl | undefined;
  readonly scopeGraceMs: number;
}

interface LeaderWatch {
  readonly leader: PipeLeader;
  readonly identity: Promise<PidIdentity | undefined> | undefined;
  readonly since: number;
  isSeenInScope: boolean;
  /** Whether a look found the leader running where it belongs: in its scope, or, with none, as the process it was. */
  isFound: boolean;
  /** Whether this watch has logged that the host could not say whether the leader still runs. */
  isUnknownLogged: boolean;
}

function identityOf(pids: PidControl | undefined, pid: number): Promise<PidIdentity | undefined> | undefined {
  if (pids === undefined) {
    return undefined;
  }
  return pids.startOf(pid).then((start) => {
    if (start === undefined) {
      return;
    }
    return { pid, start };
  });
}

/**
 * Whether the leader is still the process it was: kept while it is, and while the host will not say, which is never
 * read as its end (logged once a watch). A leader whose start could not be read is asked of by its pid alone, and is
 * ended only once no process has the pid.
 */
async function isStillRunning(
  deps: Pick<LeaderObservationDeps, "pids" | "logger">,
  watch: LeaderWatch,
): Promise<boolean> {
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

function isInScope(
  membership: ContainmentMembership,
  leader: { readonly pid: number; readonly scope: ScopeName },
): boolean {
  return countsAsInScope(membership.membership({ id: leader.scope, leader: leader.pid }, leader.pid));
}

async function isLeaderThere(
  deps: Pick<LeaderObservationDeps, "membership" | "pids">,
  leader: { readonly pid: number; readonly scope: ScopeName | undefined },
): Promise<boolean> {
  if (leader.scope !== undefined) {
    return isInScope(deps.membership, { pid: leader.pid, scope: leader.scope });
  }
  if (deps.pids === undefined) {
    return true;
  }
  return (await deps.pids.startOf(leader.pid)) !== undefined;
}

async function isLeaderRunning(deps: LeaderObservationDeps, watch: LeaderWatch): Promise<boolean> {
  const { leader } = watch;
  if (leader.scope === undefined) {
    watch.isFound = await isStillRunning(deps, watch);
    return watch.isFound;
  }
  if (isInScope(deps.membership, { pid: leader.pid, scope: leader.scope })) {
    watch.isSeenInScope = true;
    watch.isFound = true;
    return true;
  }
  if (watch.isSeenInScope || deps.clock.monotonicMs() - watch.since >= deps.scopeGraceMs) {
    return false;
  }
  return await isStillRunning(deps, watch);
}

function signalLeader(
  deps: Pick<LeaderObservationDeps, "pids" | "logger">,
  watch: LeaderWatch,
  signal: SeatSignal,
): void {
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

function watchOf(deps: Pick<LeaderObservationDeps, "clock" | "pids">, leader: PipeLeader): LeaderWatch {
  return {
    leader,
    identity: identityOf(deps.pids, leader.pid),
    since: deps.clock.monotonicMs(),
    isSeenInScope: leader.isSeenInScope,
    isFound: false,
    isUnknownLogged: false,
  };
}

export type { LeaderObservationDeps, LeaderWatch, PipeLeader };
export { isLeaderRunning, isLeaderThere, signalLeader, watchOf };
