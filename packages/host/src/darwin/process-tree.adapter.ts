import { existsSync } from "node:fs";

const WHITESPACE = /\s+/u;

function directChildren(pid: number): number[] {
  const out = Bun.spawnSync(["/usr/bin/pgrep", "-P", String(pid)], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  if (out.exitCode !== 0) {
    return [];
  }
  const result: number[] = [];
  for (const token of new TextDecoder().decode(out.stdout).trim().split(WHITESPACE)) {
    const parsed = Number(token);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      result.push(parsed);
    }
  }
  return result;
}

function collectDescendants(rootPid: number): number[] {
  if (!existsSync("/usr/bin/pgrep")) {
    return [];
  }
  const descendants: number[] = [];
  const queue: number[] = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (current !== undefined) {
      for (const child of directChildren(current)) {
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

export { killDarwinDescendants };
