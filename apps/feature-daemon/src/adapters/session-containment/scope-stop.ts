import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { type SessionDeps, sweep, treeOf } from "@seatd/host/session-membership";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidControl } from "#features/seats/seat-pipe.port.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";

/*
 * How session containment stops a scope (.dev/plans/macos-support, milestone 10), from its id alone or with the leader
 * the daemon names: a hangup and a continue to everything found, a wait up to the stop timeout, then for whatever
 * remains rounds of stopping every process, looking again until two looks agree, killing each and confirming it gone.
 * Freezing first is what keeps a member from forking away between a look and its kill. A process found once stays a
 * target while it lives, so a leader that dies first does not take what it started out of reach.
 */

/** How many freeze-and-kill rounds a stop makes before it says it failed. */
const STOP_ROUNDS = 5;
/** How many looks a freeze makes for two that agree. */
const FREEZE_LOOKS = 10;
/** How often a stop looks again while it waits. */
const LOOK_MS = 50;
/** How long a killed process is given to be gone. */
const KILL_WAIT_MS = 2000;
/** A stop's sweep: more processes than one seat holds, and as long as a look may take on a loaded host. */
const SWEEP_PROCESSES = 4096;
const SWEEP_MS = 2000;
const HANGUP: readonly SeatSignal[] = ["SIGHUP", "SIGCONT"];

/** What a stop reads, signals and waits through. */
interface StopDeps {
  readonly facts: ProcessFacts;
  readonly pids: PidControl;
  readonly logger: Logger;
  readonly stopTimeoutMs: number;
}

/** One stop: its scope, the leader the daemon named, and every process found so far, by its start. */
interface Stop {
  readonly deps: StopDeps;
  readonly scope: ScopeName;
  readonly leader: number | undefined;
  readonly found: Map<number, string>;
}

function sessionOf(deps: StopDeps): SessionDeps {
  return { facts: deps.facts, now: (): number => performance.now() };
}

/** Whether `pid` is still the process found under it. */
function isStillFound(stop: Stop, pid: number): boolean {
  const fact = stop.deps.facts.fact(pid);
  return fact.kind === "known" && fact.value.start === stop.found.get(pid);
}

/**
 * Everything of the scope now: the sweep, and the tree of every process found before that still lives, each kept with
 * its start. Unreadable when the sweep was.
 */
function targetsOf(stop: Stop): Read<readonly number[]> {
  const session = sessionOf(stop.deps);
  const budget = { processes: SWEEP_PROCESSES, until: performance.now() + SWEEP_MS };
  const swept = sweep(session, { id: stop.scope, leader: stop.leader, budget });
  if (swept.kind !== "known") {
    return swept;
  }
  const targets = new Set(swept.value);
  for (const pid of [...stop.found.keys()].filter((known) => isStillFound(stop, known))) {
    const tree = treeOf(session, { id: stop.scope, root: pid, budget });
    let below: readonly number[] = [pid];
    if (tree.kind === "known") {
      below = tree.value;
    }
    for (const each of below) {
      targets.add(each);
    }
  }
  const live: number[] = [];
  for (const pid of targets) {
    const fact = stop.deps.facts.fact(pid);
    if (fact.kind === "known" && (stop.found.get(pid) ?? fact.value.start) === fact.value.start) {
      stop.found.set(pid, fact.value.start);
      live.push(pid);
    }
  }
  return { kind: "known", value: live.sort((left, right) => left - right) };
}

/** Sends each signal, in order, to each target, while its pid is still the process found under it. */
async function signalAll(
  stop: Stop,
  request: { readonly pids: readonly number[]; readonly signals: readonly SeatSignal[] },
): Promise<void> {
  // A pid of 1 or below names init or a whole group, never one process of a seat.
  const pids = request.pids.filter((pid) => pid > 1);
  const [signal, ...rest] = request.signals;
  if (signal === undefined) {
    return;
  }
  await Promise.all(
    pids.map((pid) => stop.deps.pids.signal({ pid, start: stop.found.get(pid) ?? "" }, signal)),
  );
  await signalAll(stop, { pids, signals: rest });
}

/** Waits until nothing of the scope is found, up to `until` on the monotonic clock; whether it got there. */
async function emptiedBy(stop: Stop, until: number): Promise<boolean> {
  const targets = targetsOf(stop);
  if (targets.kind === "known" && targets.value.length === 0) {
    return true;
  }
  if (performance.now() >= until) {
    return false;
  }
  await Bun.sleep(LOOK_MS);
  return await emptiedBy(stop, until);
}

/**
 * Stops every target, looking again and stopping what is new, until two looks agree or the looks run out: the last
 * look's targets. `before` is what the look before saw.
 */
async function freeze(
  stop: Stop,
  looks: { readonly left: number; readonly before: string },
): Promise<Read<readonly number[]>> {
  const targets = targetsOf(stop);
  if (targets.kind !== "known") {
    return targets;
  }
  const seen = targets.value.join(" ");
  if (seen === looks.before || looks.left <= 1) {
    return targets;
  }
  await signalAll(stop, { pids: targets.value, signals: ["SIGSTOP"] });
  return await freeze(stop, { left: looks.left - 1, before: seen });
}

/** Waits until none of `pids` is the process found under it any more, up to `until`. */
async function goneBy(
  stop: Stop,
  request: { readonly pids: readonly number[]; readonly until: number },
): Promise<void> {
  if (!request.pids.some((pid) => isStillFound(stop, pid)) || performance.now() >= request.until) {
    return;
  }
  await Bun.sleep(LOOK_MS);
  await goneBy(stop, request);
}

/** One round: freeze, kill each, and wait for each to be gone. Whether anything was left to kill. */
async function killRound(stop: Stop): Promise<Read<boolean>> {
  const frozen = await freeze(stop, { left: FREEZE_LOOKS, before: "" });
  if (frozen.kind !== "known") {
    return frozen;
  }
  if (frozen.value.length === 0) {
    return { kind: "known", value: false };
  }
  await signalAll(stop, { pids: frozen.value, signals: ["SIGKILL"] });
  await goneBy(stop, { pids: frozen.value, until: performance.now() + KILL_WAIT_MS });
  return { kind: "known", value: true };
}

/** Freeze-and-kill rounds until nothing is left, `left` more at most: what the stop answers. */
async function killRounds(stop: Stop, left: number): Promise<ScopeStopOutcome> {
  if (left === 0) {
    if (await emptiedBy(stop, performance.now())) {
      return "stopped";
    }
    stop.deps.logger.warn("scope stop failed: processes outlived every round", { scope: stop.scope });
    return "failed";
  }
  const killed = await killRound(stop);
  if (killed.kind !== "known") {
    stop.deps.logger.warn("scope stop failed: its processes could not be listed", { scope: stop.scope });
    return "failed";
  }
  if (!killed.value) {
    return "stopped";
  }
  return await killRounds(stop, left - 1);
}

/** Ends every process of `scope`: `gone` when none was found, `failed` when a look failed or something outlived it. */
async function stopScope(
  deps: StopDeps,
  request: { readonly scope: ScopeName; readonly leader: number | undefined },
): Promise<ScopeStopOutcome> {
  const stop: Stop = { deps, ...request, found: new Map() };
  const first = targetsOf(stop);
  if (first.kind !== "known") {
    deps.logger.warn("scope stop failed: its processes could not be listed", { scope: request.scope, first });
    return "failed";
  }
  if (first.value.length === 0) {
    return "gone";
  }
  await signalAll(stop, { pids: first.value, signals: HANGUP });
  if (await emptiedBy(stop, performance.now() + deps.stopTimeoutMs)) {
    return "stopped";
  }
  return await killRounds(stop, STOP_ROUNDS);
}

export type { StopDeps };
export { stopScope };
