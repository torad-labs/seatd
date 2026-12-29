import { err, ok, type Result } from "../result.ts";

/** The line of `/proc/<pid>/cgroup` that names the unified hierarchy's cgroup (cgroups(7)). */
const UNIFIED_RECORD = "0::";

/** The unified hierarchy's cgroup path in a process's record, or undefined where it has none. */
export function unifiedPathOf(records: string): string | undefined {
  return records
    .trim()
    .split("\n")
    .find((record) => record.startsWith(UNIFIED_RECORD))
    ?.slice(UNIFIED_RECORD.length);
}

/**
 * The cgroup path of the scope a process runs in, from its `/proc/<pid>/cgroup`: the unified hierarchy's line, cut
 * after the scope's own segment, so a process in a cgroup nested in the scope still names the scope. A process
 * outside the scope, or a line naming the scope twice or climbing with `..`, has none, and the reason says why.
 */
export function scopeCgroupPathOf(records: string, scope: string): Result<string, string> {
  const path = unifiedPathOf(records);
  if (path === undefined || !path.startsWith("/") || path.split("/").includes("..")) {
    return err("unified scope membership is unavailable");
  }
  const segments = path.split("/");
  const scopeIndex = segments.indexOf(scope);
  if (scopeIndex < 0 || segments.lastIndexOf(scope) !== scopeIndex) {
    return err("the leader is outside its authoritative seat scope");
  }
  return ok(segments.slice(0, scopeIndex + 1).join("/"));
}
