/** The line of `/proc/<pid>/cgroup` that names the unified hierarchy's cgroup (cgroups(7)). */
const UNIFIED_RECORD = "0::";

/** A scope's cgroup path, or why a record names none. Shaped as the daemon's own Result, so either reads it. */
export type CgroupPath =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string };

/**
 * The cgroup path of the scope a process runs in, from its `/proc/<pid>/cgroup`: the unified hierarchy's line, cut
 * after the scope's own segment, so a process in a cgroup nested in the scope still names the scope. A process
 * outside the scope, or a line naming the scope twice or climbing with `..`, has none, and the reason says why.
 */
export function scopeCgroupPathOf(records: string, scope: string): CgroupPath {
  const path = records
    .trim()
    .split("\n")
    .find((record) => record.startsWith(UNIFIED_RECORD))
    ?.slice(UNIFIED_RECORD.length);
  if (path === undefined || !path.startsWith("/") || path.split("/").includes("..")) {
    return { ok: false, error: "unified scope membership is unavailable" };
  }
  const segments = path.split("/");
  const scopeIndex = segments.indexOf(scope);
  if (scopeIndex < 0 || segments.lastIndexOf(scope) !== scopeIndex) {
    return { ok: false, error: "the leader is outside its authoritative seat scope" };
  }
  return { ok: true, value: segments.slice(0, scopeIndex + 1).join("/") };
}
