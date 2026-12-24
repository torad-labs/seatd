import type { MemberBudget } from "@seatd/host/containment-membership.port";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { type SweepDeps, sweep, treeOf } from "@seatd/host/session-membership";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidControl, PidIdentity } from "#features/seats/seat-pipe.port.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { type FrozenHold, holdFrozen, releaseGone } from "./frozen-hold.ts";
import { type OwnProcesses, sparedOf } from "./own-processes.ts";

/*
 * How session containment stops a scope (.dev/plans/macos-support, milestone 10), from its id alone or with the leader
 * the daemon names: a hangup and a continue to everything found, a wait up to the stop timeout, then for whatever
 * remains rounds of stopping every process, looking again until two looks agree, killing each and confirming it gone.
 * Freezing first is what keeps a member from forking away between a look and its kill. A process found once stays a
 * target while it lives, so a leader that dies first does not take what it started out of reach. Each look reads each
 * process once, and the event loop turns before every look and every signal sent to all targets, so a seat of
 * thousands of processes holds the daemon for one look at a time, never for the whole stop. What a stop freezes is held
 * (frozen-hold.ts) until it is gone, so a daemon that exits between the freeze and the kill kills it as it leaves.
 * The daemon and its terminal holder are never a stop's targets, nor is what they started, even where they carry the
 * scope's id (own-processes.ts). A process the system will not let this user signal, as the command `sudo` runs, is left
 * and not waited for: the stop ends everything else, then answers `failed` if that one still runs.
 *
 * A process no scope holds, as a program that moved out of its seat's, is stopped the same way, from its own tree alone.
 */

/** How many freeze-and-kill rounds a stop makes before it says it failed. */
const STOP_ROUNDS = 5;
/** How many looks a freeze makes for two that agree. */
const FREEZE_LOOKS = 10;
/** How often a stop looks again while it waits. */
const LOOK_MS = 50;
/** How long a killed process is given to be gone. */
const KILL_WAIT_MS = 2000;
/** A stop's sweep: more processes than one seat holds. */
const SWEEP_PROCESSES = 4096;
const HANGUP: readonly SeatSignal[] = ["SIGHUP", "SIGCONT"];

/** What a stop reads, signals and waits through. */
interface StopDeps {
  readonly facts: ProcessFacts;
  readonly pids: Pick<PidControl, "signal">;
  readonly logger: Logger;
  readonly stopTimeoutMs: number;
  /** The daemon and its terminal holder, which no stop signals. */
  readonly ownProcesses: OwnProcesses;
  /** What every stop of this daemon has frozen and not seen gone, killed if the daemon exits first. */
  readonly hold: FrozenHold;
}

/** One stop: its scope, the leader the daemon named, and every process found so far, by its start. */
interface Stop {
  readonly deps: StopDeps;
  /** Undefined for the stop of one process's tree, which begins with that process found. */
  readonly scope: ScopeName | undefined;
  readonly leader: number | undefined;
  readonly found: Map<number, string>;
  /** The processes the system refused the last signal to, which nothing this stop does will end. */
  readonly refused: Set<number>;
}

/** What a log line names the stop by. */
function namesOf(stop: Stop): Pick<Stop, "scope" | "leader"> {
  return { scope: stop.scope, leader: stop.leader };
}

/** Lets the event loop turn before a stop's next look or signal, so the daemon serves every other seat between them. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** `read`'s answer for `key`, read once and kept in `memo` after. */
function once<Key, Value extends object>(
  memo: Map<Key, Value>,
  entry: { readonly key: Key; read(): Value },
): Value {
  const kept = memo.get(entry.key);
  if (kept !== undefined) {
    return kept;
  }
  const value = entry.read();
  memo.set(entry.key, value);
  return value;
}

/**
 * The host's facts as one look reads them: each process's fact, children and environment asked of the host once,
 * however many walks of the look ask again, so a look costs one read of each process and a tree walked twice is walked
 * in memory. Identity is read afresh, since a walk up a process's parents reads each step twice to compare.
 */
function lookFacts(facts: ProcessFacts): ProcessFacts {
  const factsRead = new Map<number, ReturnType<ProcessFacts["fact"]>>();
  const childrenRead = new Map<number, Read<readonly number[]>>();
  const environmentsRead = new Map<string, ReturnType<ProcessFacts["environment"]>>();
  return {
    ...facts,
    fact: (pid: number): ReturnType<ProcessFacts["fact"]> =>
      once(factsRead, { key: pid, read: () => facts.fact(pid) }),
    children: (pid: number): Read<readonly number[]> =>
      once(childrenRead, { key: pid, read: () => facts.children(pid) }),
    environment: (pid: number, names: readonly string[]): ReturnType<ProcessFacts["environment"]> =>
      once(environmentsRead, { key: `${pid} ${names.join(" ")}`, read: () => facts.environment(pid, names) }),
  };
}

/** Each of `pids` with the start it was found with. */
function identitiesOf(stop: Stop, pids: readonly number[]): PidIdentity[] {
  return pids.map((pid) => ({ pid, start: stop.found.get(pid) ?? "" }));
}

/**
 * Whether `pid` may still be the process found under it: only a proof that it ended says no. Asked of its identity,
 * which macOS gives of a setuid program and of another user's, whose fact it refuses.
 */
function isStillFound(stop: Stop, pid: number): boolean {
  const now = stop.deps.facts.identity(pid);
  return now.kind === "unreadable" || (now.kind === "known" && now.value.start === stop.found.get(pid));
}

/** Every process the stop's scope holds; none for the stop of one process's tree, which has no scope to sweep. */
function sweptOf(stop: Stop, session: SweepDeps, budget: MemberBudget): Read<readonly number[]> {
  if (stop.scope === undefined) {
    return { kind: "known", value: [] };
  }
  return sweep(session, { id: stop.scope, leader: stop.leader, budget });
}

/**
 * Everything of the scope now, read as one look: each process found before that may still run, and each new one of the
 * sweep and of those processes' trees, kept with its start. A new one whose fact the host refuses, as macOS does another
 * user's, is left out. Unreadable when the sweep was.
 */
function targetsOf(stop: Stop): Read<readonly number[]> {
  const spared = sparedOf(stop.deps);
  const session: SweepDeps = { facts: lookFacts(stop.deps.facts), spared };
  const budget = { processes: SWEEP_PROCESSES };
  const swept = sweptOf(stop, session, budget);
  if (swept.kind !== "known") {
    return swept;
  }
  const targets = [...stop.found.keys()].filter((pid) => !spared.has(pid) && isStillFound(stop, pid));
  const seen = new Set(swept.value);
  for (const root of targets) {
    const tree = treeOf(session, { id: stop.scope, root, budget });
    if (tree.kind === "known") {
      for (const pid of tree.value) {
        seen.add(pid);
      }
    }
  }
  for (const pid of [...seen].filter((each) => !stop.found.has(each))) {
    const fact = session.facts.fact(pid);
    if (fact.kind === "known") {
      stop.found.set(pid, fact.value.start);
      targets.push(pid);
    }
  }
  return { kind: "known", value: targets.sort((left, right) => left - right) };
}

/** One look at the scope, after the loop has turned. */
async function look(stop: Stop): Promise<Read<readonly number[]>> {
  await nextTurn();
  return targetsOf(stop);
}

/**
 * Sends `signal` to `pid`, while it is still the process found under it. The stop goes on past a refusal, logged once for
 * a process that refuses every signal.
 */
async function signalFound(
  { deps, found, refused }: Stop,
  { pid, signal }: { readonly pid: number; readonly signal: SeatSignal },
): Promise<void> {
  try {
    await deps.pids.signal({ pid, start: found.get(pid) ?? "" }, signal);
    refused.delete(pid);
  } catch (refusal) {
    if (!refused.has(pid)) {
      refused.add(pid);
      deps.logger.warn("a stop could not signal a process", { pid, error: String(refusal) });
    }
  }
}

/** Sends each signal, in order, to each target. */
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
  await nextTurn();
  await Promise.all(pids.map((pid) => signalFound(stop, { pid, signal })));
  await signalAll(stop, { pids, signals: rest });
}

/**
 * Waits until nothing of the scope is found but what refuses its signals, up to `until` on the monotonic clock; whether
 * nothing at all is.
 */
async function emptiedBy(stop: Stop, until: number): Promise<boolean> {
  const targets = await look(stop);
  if (targets.kind === "known" && targets.value.every((pid) => stop.refused.has(pid))) {
    return targets.value.length === 0;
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
  const targets = await look(stop);
  if (targets.kind !== "known") {
    return targets;
  }
  const seen = targets.value.join(" ");
  if (seen === looks.before || looks.left <= 1) {
    return targets;
  }
  holdFrozen(stop.deps.hold, identitiesOf(stop, targets.value));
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

/** Lets the hold go of every process the stop found that is gone, however it ended. */
function releaseFoundGone(stop: Stop): void {
  const gone = [...stop.found.keys()].filter((pid) => !isStillFound(stop, pid));
  releaseGone(stop.deps.hold, identitiesOf(stop, gone));
}

/** One round: freeze, kill each, and wait for each it killed to be gone. Whether it killed any. */
async function killRound(stop: Stop): Promise<Read<boolean>> {
  const frozen = await freeze(stop, { left: FREEZE_LOOKS, before: "" });
  if (frozen.kind !== "known") {
    return frozen;
  }
  await signalAll(stop, { pids: frozen.value, signals: ["SIGKILL"] });
  const killed = frozen.value.filter((pid) => !stop.refused.has(pid));
  await goneBy(stop, { pids: killed, until: performance.now() + KILL_WAIT_MS });
  releaseFoundGone(stop);
  return { kind: "known", value: killed.length > 0 };
}

/** Freeze-and-kill rounds until one has nothing to kill, `left` at most: what the stop answers. */
async function killRounds(stop: Stop, left: number): Promise<ScopeStopOutcome> {
  const killed = await killRound(stop);
  if (killed.kind !== "known") {
    stop.deps.logger.warn("a stop failed: its processes could not be listed", namesOf(stop));
    return "failed";
  }
  if (killed.value && left > 1) {
    return await killRounds(stop, left - 1);
  }
  if (await emptiedBy(stop, performance.now())) {
    return "stopped";
  }
  stop.deps.logger.warn("a stop failed: some of its processes still run", namesOf(stop));
  return "failed";
}

/** Hangs up on everything of the stop's scope, waits, then freezes and kills what is left: what the stop answers. */
async function endAllOf(stop: Stop): Promise<ScopeStopOutcome> {
  const { deps } = stop;
  const first = await look(stop);
  if (first.kind !== "known") {
    deps.logger.warn("a stop failed: its processes could not be listed", { ...namesOf(stop), first });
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

/** Runs the stop. At its end the hold lets go of whatever it froze that is gone, a round cut short included. */
async function run(stop: Stop): Promise<ScopeStopOutcome> {
  const outcome = await endAllOf(stop);
  releaseFoundGone(stop);
  return outcome;
}

/** Ends every process of `scope`: `gone` when none was found, `failed` when a look failed or something outlived it. */
function stopScope(
  deps: StopDeps,
  request: { readonly scope: ScopeName; readonly leader: number | undefined },
): Promise<ScopeStopOutcome> {
  return run({ deps, ...request, found: new Map(), refused: new Set() });
}

/**
 * Ends `root` and everything it started, wherever they run: `gone` when the process table does not show that life, as
 * once it has ended.
 */
function stopTree(deps: StopDeps, root: PidIdentity): Promise<ScopeStopOutcome> {
  const found = new Map([[root.pid, root.start]]);
  return run({ deps, scope: undefined, leader: root.pid, found, refused: new Set() });
}

export type { StopDeps };
export { stopScope, stopTree };
