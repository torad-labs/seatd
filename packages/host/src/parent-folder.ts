/** The path's parent folder, POSIX-split so the result cannot drift with a runtime's path semantics. */
export function parentFolderOf(path: string): string {
  const separator = path.lastIndexOf("/");
  if (separator < 0) {
    return ".";
  }
  if (separator === 0) {
    return "/";
  }
  return path.slice(0, separator);
}
