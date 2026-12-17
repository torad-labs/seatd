import type { ContainmentMembership, Membership } from "@seatd/host/containment-membership.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { ProcessObserver, ProcessOwner } from "#adapters/transcripts/process-observation.types.ts";
import { startedAtMsOf, wallClockMsOf } from "#adapters/transcripts/process-reads.policy.ts";
import type { SeatProcess } from "#adapters/transcripts/transcript-locator.adapter.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/*
 * When a seat's process started, as the transcript lookup and the status read date their evidence by. The daemon
 * stamps it as the episode the pid opened, which is now for a process this daemon took over from a caller that
 * registered it again after a restart, or that waited for this daemon to start: hours after the process began, while
 * every record the process wrote is dated by when it began, so each would read as an earlier process's, its
 * transcript would be lost and its last turn would not count. The kernel knows when the process began, so the start
 * is the earlier of the two: the process's own records stay its, and a record a process that had the pid before left
 * behind, written before the kernel's start, never is.
 */

/** When the leader of a seat began on the wall clock, in ms, or undefined while the host cannot say. */
type LeaderStart = (leader: ProcessOwner) => number | undefined;

/**
 * Which answers let the leader's pid be dated as the seat's leader: any but a proof that the process with that pid is
 * outside the scope, which makes it another process. One still entering its scope is the leader, started already.
 */
const DATES_AS_LEADER: Readonly<Record<Membership, boolean>> = {
  inside: true,
  entering: true,
  unknown: true,
  outside: false,
};

/**
 * The leader dated from its own one read (`/proc/<pid>/stat` on Linux), never a walk of its scope, so a scope crowded
 * with children or threads still answers, and the main loop never waits on one. A leader the host places outside
 * the seat's scope is another process with its pid, and is not dated.
 */
function leaderStartOfHost(host: {
  readonly facts: ProcessFacts;
  readonly membership: ContainmentMembership;
}): LeaderStart {
  return (leader: ProcessOwner): number | undefined => {
    if (
      leader.scope !== undefined &&
      !DATES_AS_LEADER[host.membership.membership({ id: leader.scope, leader: leader.pid }, leader.pid)]
    ) {
      return undefined;
    }
    const identity = host.facts.identity(leader.pid);
    if (identity.kind !== "known") {
      return undefined;
    }
    return wallClockMsOf(host.facts.startAs(identity.value.start, "utc-ctime-seconds"));
  };
}

/** The leader dated through an observer: a test's scripted one, which answers for processes in this process. */
function leaderStartOfObserver(observer: Pick<ProcessObserver, "observe" | "startAs">): LeaderStart {
  return (leader: ProcessOwner): number | undefined => {
    const observation = observer.observe(leader, { isFresh: false });
    if (observation.kind !== "known") {
      return undefined;
    }
    const seen = observation.processes.find((member) => member.pid === leader.pid);
    if (seen === undefined) {
      return undefined;
    }
    return startedAtMsOf(seen.identity, (identity, form) => observer.startAs(identity, form));
  };
}

/**
 * Dates each seat's process by the earlier of its episode's start and the kernel's, the kernel's kept once read for
 * each episode and pid. Without a way to date it, or while the host cannot, its start is its episode's.
 */
function createProcessStartDating(
  leaderStart: LeaderStart | undefined,
): (seat: SeatName, process: SeatProcess) => SeatProcess {
  const dated = new Map<SeatName, { readonly life: string; readonly startedAtMs: number }>();
  return (seat: SeatName, process: SeatProcess): SeatProcess => {
    const life = `${process.episode ?? ""}:${process.pid}`;
    const known = dated.get(seat);
    if (known?.life === life) {
      return { ...process, startedAtMs: known.startedAtMs };
    }
    const osStartedAtMs = leaderStart?.(process);
    if (osStartedAtMs === undefined) {
      return process;
    }
    const startedAtMs = Math.min(process.startedAtMs, osStartedAtMs);
    dated.set(seat, { life, startedAtMs });
    return { ...process, startedAtMs };
  };
}

export type { LeaderStart };
export { createProcessStartDating, leaderStartOfHost, leaderStartOfObserver };
