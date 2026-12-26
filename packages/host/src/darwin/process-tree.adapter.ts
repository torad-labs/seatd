import { createProcessSignals } from "../posix/process-signals.adapter.ts";
import type { ProcessFacts } from "../process-facts.port.ts";
import type { ExactProcess, GroupLeader, ProcessSignals } from "../process-signals.port.ts";
import { createDarwinProcessFacts } from "./process-facts.adapter.ts";

const TRACK_INTERVAL_MS = 25;

interface DarwinRuntime {
  readonly facts: ProcessFacts;
  readonly signals: ProcessSignals;
}

let cachedRuntime: DarwinRuntime | undefined;

function runtime(): DarwinRuntime {
  if (cachedRuntime === undefined) {
    const facts = createDarwinProcessFacts();
    cachedRuntime = { facts, signals: createProcessSignals({ facts }) };
  }
  return cachedRuntime;
}

function pushUnseen(
  pids: readonly number[],
  seen: Set<number>,
  descendants: number[],
  queue: number[],
): void {
  for (const pid of pids) {
    if (!seen.has(pid)) {
      seen.add(pid);
      descendants.push(pid);
      queue.push(pid);
    }
  }
}

function collectDescendants(facts: ProcessFacts, rootPid: number): number[] {
  const descendants: number[] = [];
  const seen = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  const inGroup = facts.inGroup(rootPid);
  if (inGroup.kind === "known") {
    pushUnseen(inGroup.value, seen, descendants, queue);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    if (current !== undefined) {
      const children = facts.children(current);
      if (children.kind === "known") {
        pushUnseen(children.value, seen, descendants, queue);
      }
    }
  }
  return descendants;
}

function resolveGroupLeader(signals: ProcessSignals, rootPid: number): GroupLeader {
  const rootLife = signals.lifeOf(rootPid);
  if (rootLife.kind === "known") {
    return { kind: "life", start: rootLife.value.start };
  }
  return { kind: "child", isReaped: false };
}

interface DarwinProcessTracker {
  killAll(): void;
  stop(): void;
}

/**
 * Tracks live descendants via native libproc/sysctl calls (zero subprocess spawns) and terminates
 * both the confined process group (`-rootPid`) and any tracked descendants that left the group.
 */
function trackDarwinProcessTree(
  rootPid: number,
  options?: { readonly hasOwnProcessGroup?: boolean },
): DarwinProcessTracker {
  const { facts, signals } = runtime();
  const groupLeader = resolveGroupLeader(signals, rootPid);
  const observed = new Map<number, ExactProcess>();
  let isStopped = false;

  const sample = (): void => {
    for (const [pid, life] of [...observed]) {
      if (signals.presenceOf(life) === "gone") {
        observed.delete(pid);
      }
    }
    for (const pid of collectDescendants(facts, rootPid)) {
      if (!observed.has(pid)) {
        const life = signals.lifeOf(pid);
        if (life.kind === "known") {
          observed.set(pid, life.value);
        }
      }
    }
  };

  sample();
  const timer = setInterval(sample, TRACK_INTERVAL_MS);
  timer.unref();

  const stop = (): void => {
    if (!isStopped) {
      isStopped = true;
      clearInterval(timer);
    }
  };

  const killAll = (): void => {
    if (isStopped && observed.size === 0) {
      return;
    }
    stop();
    if (options?.hasOwnProcessGroup === true) {
      signals.signalGroup({ pgid: rootPid, leader: groupLeader }, "SIGKILL");
    }
    sample();
    const targets = [...observed.values()].toReversed();
    observed.clear();
    for (const target of targets) {
      signals.signal(target, "SIGKILL");
    }
  };

  return { killAll, stop };
}

/** Terminate every descendant process of `pid` bottom-up via `SIGKILL`. */
function killDarwinDescendants(pid: number): void {
  const { facts, signals } = runtime();
  for (const targetPid of collectDescendants(facts, pid).toReversed()) {
    const life = signals.lifeOf(targetPid);
    if (life.kind === "known") {
      signals.signal(life.value, "SIGKILL");
    }
  }
}

export type { DarwinProcessTracker };
export { killDarwinDescendants, trackDarwinProcessTree };
