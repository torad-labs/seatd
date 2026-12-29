/** A path as a profile writes it: `~`, `~/x` and a relative path are under the home, an absolute one is as given. */
export function pathUnderHome(path: string, homeDir: string): string {
  if (path === "~") {
    return homeDir;
  }
  if (path.startsWith("~/")) {
    return `${homeDir}/${path.slice(2)}`;
  }
  if (path.startsWith("/")) {
    return path;
  }
  return `${homeDir}/${path}`;
}
