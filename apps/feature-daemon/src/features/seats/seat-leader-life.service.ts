import type { Membership } from "@seatd/host/containment-membership.port";
import type { Delivery, ExactProcess } from "@seatd/host/process-signals.port";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatCore, SeatRuntime } from "./seat-core.service.ts";
import { provesLeaderGone } from "./seat-membership.service.ts";

/*
 * A seat's leader is one life of its pid, never the number alone. Its life is read as it becomes the seat's, while
 * its pid is still its own, and every question of whether it is gone asks that life first: a process the host gave
 * the number once the leader ended, unheard, is never taken for it, whatever it is or wherever it runs.
 */

/** Where a seat's leader is: `ended` once its life has, or else where the host places it now. */
type LeaderPlace = Membership | "ended";

/** One generation of a seat, as a question of its leader needs it. */
interface LeaderOwner {
  readonly core: SeatCore;
  readonly runtime: SeatRuntime;
}

/** The seat's leader as a question names it: its scope, and the pid it has. */
interface AskedLeader {
  readonly scope: ScopeName;
  readonly pid: number;
}

/**
 * Records the life `pid` names now as the generation's leader, which has just become the seat's: nothing ended
 * it yet, so the number is still its own. Where the host cannot read it, none is recorded.
 */
function recordLeader(owner: LeaderOwner, pid: number): void {
  const life = owner.core.deps.lives?.lifeOf(pid);
  owner.runtime.leader = undefined;
  if (life?.kind === "known") {
    owner.runtime.leader = life.value;
  }
}

/** The recorded life of the generation's leader, when it is the life of `pid`. */
function leaderLifeOf(runtime: SeatRuntime | undefined, pid: number | undefined): ExactProcess | undefined {
  const life = runtime?.leader;
  if (life === undefined || life.pid !== pid) {
    return undefined;
  }
  return life;
}

/**
 * Where the seat's leader is. A recorded life that has ended is `ended`, whatever holds its pid now. One still
 * running is placed by the host. One whose presence the host will not say proves nothing, and is `unknown`. A leader
 * whose life was never read is placed by its pid, as the host alone can.
 */
function placeOfLeader(owner: LeaderOwner, leader: AskedLeader): LeaderPlace {
  const { deps } = owner.core;
  const life = leaderLifeOf(owner.runtime, leader.pid);
  if (life !== undefined && deps.lives !== undefined) {
    const presence = deps.lives.presenceOf(life);
    if (presence === "gone") {
      return "ended";
    }
    if (presence === "unknown") {
      return "unknown";
    }
  }
  return deps.membership.membership({ id: leader.scope, leader: leader.pid }, leader.pid);
}

/** Whether the seat's leader is proven gone from its scope: its life ended, or it is proven to have left. */
function isLeaderGone(place: LeaderPlace): boolean {
  return place === "ended" || provesLeaderGone(place);
}

/**
 * Whether the seat's leader is proven dead: its recorded life has ended. Where it is placed proves nothing of that,
 * and a leader whose life was never read, or one the host will not answer for, is never proven dead.
 */
function isLeaderLifeEnded(owner: LeaderOwner, pid: number): boolean {
  const life = leaderLifeOf(owner.runtime, pid);
  const { lives } = owner.core.deps;
  return life !== undefined && lives !== undefined && lives.presenceOf(life) === "gone";
}

/**
 * Sends `signal` to the leader's recorded life, and to nothing else: never to a pid alone. Where its life was never
 * read, or the host keeps no signals, the answer is `unknown` and nothing is sent.
 */
function signalLeaderLife(
  owner: LeaderOwner,
  request: { readonly pid: number; readonly signal: string },
): Delivery {
  const life = leaderLifeOf(owner.runtime, request.pid);
  const signals = owner.core.deps.lives;
  if (life === undefined || signals === undefined) {
    return "unknown";
  }
  return signals.signal(life, request.signal);
}

/** Sends SIGKILL to the leader's recorded life, and to nothing else. True where the system took the signal. */
function killLeaderLife(owner: LeaderOwner, pid: number): boolean {
  return signalLeaderLife(owner, { pid, signal: "SIGKILL" }) === "sent";
}

export type { LeaderPlace };
export {
  isLeaderGone,
  isLeaderLifeEnded,
  killLeaderLife,
  leaderLifeOf,
  placeOfLeader,
  recordLeader,
  signalLeaderLife,
};
