import { existsSync } from "node:fs";

const WHITESPACE = /\s+/u;
const TRACK_INTERVAL_MS = 40;

function parsePids(output: Uint8Array): number[] {
  const result: number[] = [];
  for (const token of new TextDecoder().decode(output).trim().split(WHITESPACE)) {
    const parsed = Number(token);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      result.push(parsed);
    }
  }
  return result;
}

function queryPgrep(args: readonly string[]): number[] {
  if (!existsSync("/usr/bin/pgrep")) {
    return [];
  }
  const out = Bun.spawnSync(["/usr/bin/pgrep", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  if (out.exitCode !== 0) {
    return [];
  }
  return parsePids(out.stdout);
}

function collectDescendants(rootPid: number): number[] {
  if (!existsSync("/usr/bin/pgrep")) {
    return [];
  }
  const descendants: number[] = [];
  const queue: number[] = [rootPid, ...queryPgrep(["-g", String(rootPid)])];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current !== undefined) {
      if (current !== rootPid && !seen.has(current)) {
        seen.add(current);
        descendants.push(current);
      }
      for (const child of queryPgrep(["-P", String(current)])) {
        if (!seen.has(child)) {
          seen.add(child);
          descendants.push(child);
          queue.push(child);
        }
      }
    }
  }
  return descendants;
}

interface DarwinProcessTracker {
  killAll(): void;
  stop(): void;
}

function isPidAlive(pid: number): boolean {
  const probe = Bun.spawnSync(["/bin/kill", "-0", String(pid)], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return probe.exitCode === 0;
}

/**
 * Tracks live descendants and process-group members while `rootPid` is alive (pruning exited PIDs
 * to avoid PID-recycling hazards) so background children are terminated reliably on exit or kill.
 */
function trackDarwinProcessTree(
  rootPid: number,
  options?: { readonly hasOwnProcessGroup?: boolean },
): DarwinProcessTracker {
  const observed = new Set<number>();
  let isStopped = false;
  const sample = (): void => {
    for (const existing of [...observed]) {
      if (!isPidAlive(existing)) {
        observed.delete(existing);
      }
    }
    for (const pid of collectDescendants(rootPid)) {
      observed.add(pid);
    }
  };
  sample();
  const timer = setInterval(sample, TRACK_INTERVAL_MS);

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
    sample();
    if (!existsSync("/bin/kill")) {
      observed.clear();
      return;
    }
    if (options?.hasOwnProcessGroup === true) {
      Bun.spawnSync(["/bin/kill", "-KILL", "--", `-${rootPid}`], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
    }
    const targets = [...observed].toReversed();
    observed.clear();
    if (targets.length > 0) {
      Bun.spawnSync(["/bin/kill", "-KILL", ...targets.map(String)], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
    }
  };

  return { killAll, stop };
}

/** Terminate every descendant process of `pid` bottom-up via `/bin/kill -KILL`. */
function killDarwinDescendants(pid: number): void {
  const descendants = collectDescendants(pid);
  if (descendants.length > 0 && existsSync("/bin/kill")) {
    Bun.spawnSync(["/bin/kill", "-KILL", ...descendants.toReversed().map(String)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
  }
}

export type { DarwinProcessTracker };
export { killDarwinDescendants, trackDarwinProcessTree };
