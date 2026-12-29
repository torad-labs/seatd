/** The folder `path` sits in, or "" for a bare name. */
export function folderOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

/** `path` without the slash it may end in, as `new URL("..", import.meta.url)` leaves one. */
export function withoutTrailingSlash(path: string): string {
  if (path.endsWith("/")) {
    return path.slice(0, -1);
  }
  return path;
}
