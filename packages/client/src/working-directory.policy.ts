/** A `--work-dir` as an absolute path, not yet normalized: a relative one is taken from `cwd`. */
function joinWorkDir(input: { readonly path: string; readonly cwd: string }): string {
  if (input.path.startsWith("/")) {
    return input.path;
  }
  return `${input.cwd}/${input.path}`;
}

/**
 * An absolute, normalized folder for a `--work-dir`: a relative one is taken from the caller's cwd, and
 * `.` and `..` are resolved, because the daemon refuses anything that is not absolute (§2.2).
 */
export function resolveWorkDir(input: { readonly path: string; readonly cwd: string }): string {
  const joined = joinWorkDir(input);
  const kept: string[] = [];
  for (const segment of joined.split("/")) {
    if (segment === "..") {
      kept.pop();
    } else if (segment !== "" && segment !== ".") {
      kept.push(segment);
    }
  }
  return `/${kept.join("/")}`;
}
