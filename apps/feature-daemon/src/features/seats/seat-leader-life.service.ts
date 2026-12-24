import type { Membership } from "@seatd/host/containment-membership.port";
import type { Delivery, ExactProcess } from "@seatd/host/process-signals.port";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore, SeatRuntime } from "./seat-core.service.ts";

/*
 * A seat's leader is one life of its pid, never the number alone. Its life is read as it becomes the seat's, while
 * its pid is still its own, and every question of whether it is gone asks that life first: a process the host gave
 * the number once the leader ended, unheard, is never taken for it, whatever it is or wherever it runs. Only that end
 * makes a leader gone: a program that moved to another scope, as `systemd-run --user --scope` moves the program it
 * becomes, is still the seat's leader.
 */

/** Where a seat's leader is: `ended` once its life has, or else where the host places that life now. */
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
 * whose life was never read is `ended` once no process has its pid, and is placed by that pid until then, but for one
 * outside the scope, which may be another process and is `unknown`.
 */
function placeOfLeader(owner: LeaderOwner, leader: AskedLeader): LeaderPlace {
  const { deps } = owner.core;
  const life = leaderLifeOf(owner.runtime, leader.pid);
  const presence = deps.lives?.presenceOf(life ?? { pid: leader.pid });
  if (presence === "gone") {
    return "ended";
  }
  if (life !== undefined && presence === "unknown") {
    return "unknown";
  }
  const place = deps.membership.membership({ id: leader.scope, leader: leader.pid }, leader.pid);
  if (life === undefined && place === "outside") {
    return "unknown";
  }
  return place;
}

/** Where the leader of a seat in a scope is, while it may still run; undefined for a seat with none such. */
function placeOfScopedLeader(core: SeatCore, seat: SeatName): LeaderPlace | undefined {
  const state = core.deps.registry.get(seat)?.state;
  const runtime = core.runtimes.get(seat);
  if ((state?.kind !== "live" && state?.kind !== "killing") || runtime === undefined) {
    return undefined;
  }
  if (state.scope === undefined) {
    return undefined;
  }
  return placeOfLeader({ core, runtime }, { scope: state.scope, pid: state.pid });
}

/**
 * Whether the seat's program runs in another scope than the seat's own. A seat's `systemd-run` whose parent ended
 * before systemd moved it in reads so too, until it is moved.
 */
function hasChangedScope(core: SeatCore, seat: SeatName): boolean {
  return placeOfScopedLeader(core, seat) === "outside";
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
  hasChangedScope,
  isLeaderLifeEnded,
  killLeaderLife,
  leaderLifeOf,
  placeOfLeader,
  placeOfScopedLeader,
  recordLeader,
  signalLeaderLife,
};
